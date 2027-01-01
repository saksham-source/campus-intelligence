import { maxFileBytes } from './upload-limits.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connect as socketConnect } from 'node:net';
import { S3Client, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, missing, parse, Problem, uuid, wantedVersion } from './errors.js';
import { idempotent } from './idempotency.js';
import { AdapterFailure, publish } from './jobs.js';
import { getRecord, requireOwner } from './records.js';
import { digest, fieldAAD, seal, unseal } from './security.js';

const formats = {
  'application/pdf': { signature: Buffer.from('%PDF-'), extension: 'pdf' },
  'image/jpeg': { signature: Buffer.from([0xff,0xd8,0xff]), extension: 'jpg' },
  'image/png': { signature: Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), extension: 'png' }
};
const timeout = 15000;

export { maxFileBytes } from './upload-limits.js';

export function createStorage(settings) {
  const client = new S3Client({
    region: settings.S3_REGION, maxAttempts: 1,
    ...(settings.S3_ENDPOINT && { endpoint: settings.S3_ENDPOINT, forcePathStyle: true })
  });
  const signer = settings.S3_SIGNING_ENDPOINT
    ? new S3Client({ region: settings.S3_REGION, endpoint: settings.S3_SIGNING_ENDPOINT, forcePathStyle: true, maxAttempts: 1 })
    : client;
  const send = (Command, args = {}, limit = timeout) => client.send(new Command({ Bucket: settings.S3_BUCKET, ...args }),
    { abortSignal: AbortSignal.timeout(limit) });
  return {
    async probe() { await send(HeadBucketCommand); },
    async store(file, bytes) {
      const checksum = file.sha256.toString('base64');
      try {
        await send(PutObjectCommand, {
          Key: file.object_key, Body: bytes, ContentType: file.content_type, ContentLength: bytes.length,
          ChecksumSHA256: checksum, Metadata: { fingerprint: file.sha256.toString('hex') },
          ServerSideEncryption: 'AES256', IfNoneMatch: '*'
        });
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 412) throw error;
        const previous = await send(HeadObjectCommand, { Key: file.object_key });
        if (previous.Metadata?.fingerprint !== file.sha256.toString('hex') || previous.ContentLength !== bytes.length) {
          throw new AdapterFailure('MANUAL_REVIEW');
        }
      }
    },
    async remove(file) {
      // A delete marker alone leaves older versions retrievable. The admissions
      // bucket must be unversioned, or its deletion adapter must purge versions.
      const result = await send(DeleteObjectCommand, { Key: file.object_key });
      if (result.DeleteMarker) throw new AdapterFailure('MANUAL_REVIEW');
    },
    async read(file) {
      const result = await send(GetObjectCommand, { Key: file.object_key }, 7000);
      if (!result.Body || result.ContentLength > maxFileBytes) {
        result.Body?.destroy();
        throw new AdapterFailure('FILE_UNAVAILABLE');
      }
      const chunks = [];
      let length = 0;
      for await (const chunk of result.Body) {
        length += chunk.length;
        if (length > maxFileBytes) throw new AdapterFailure('FILE_UNAVAILABLE');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
    async link(file) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        return await Promise.race([
          getSignedUrl(signer, new GetObjectCommand({ Bucket: settings.S3_BUCKET, Key: file.object_key,
            ResponseCacheControl: 'private, no-store',
            ResponseContentType: 'application/octet-stream',
            ResponseContentDisposition: 'attachment; filename="campus-document.' + formats[file.content_type].extension + '"' }), { expiresIn: 300 }),
          new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('Storage signing timeout')), { once: true }))
        ]);
      } finally { clearTimeout(timer); }
    }
  };
}

export function scanBytes(settings, bytes) {
  if (!settings.CLAMD_HOST) throw new AdapterFailure('ADAPTER_UNCONFIGURED');
  return new Promise((resolve, reject) => {
    const socket = socketConnect({ host: settings.CLAMD_HOST, port: settings.CLAMD_PORT });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new AdapterFailure('TEMPORARY_UNAVAILABLE'));
    }, timeout);
    const finish = error => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    let response = '';
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        const chunk = bytes.subarray(offset, offset + 64 * 1024);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(chunk.length);
        socket.write(length);
        socket.write(chunk);
      }
      socket.write(Buffer.alloc(4));
    });
    socket.on('data', data => {
      response += data.toString();
      if (/^stream: OK\0$/.test(response)) finish();
      else if (response.endsWith(' FOUND\0')) finish(new AdapterFailure('FILE_REJECTED'));
      else if (response.includes('\0') || response.length > 4096) finish(new AdapterFailure('TEMPORARY_UNAVAILABLE'));
    });
    socket.on('error', () => finish(new AdapterFailure('TEMPORARY_UNAVAILABLE')));
    socket.on('end', () => finish(new AdapterFailure('TEMPORARY_UNAVAILABLE')));
  });
}

export function storageAdapters(settings, storage, scan = bytes => scanBytes(settings, bytes)) {
  return {
    'file.store': async ({ job, run }) => {
      const file = await run(db => one(db, `SELECT f.*,s.encrypted_bytes FROM private_files f
        JOIN file_staging s ON (f.organization_id,f.id)=(s.organization_id,s.file_id)
        WHERE f.id=$1 AND f.status='pending'`, [job.object_id]));
      if (!file) throw new AdapterFailure('FILE_UNAVAILABLE');
      const bytes = unseal(settings, JSON.parse(file.encrypted_bytes.toString()), fieldAAD(job.organization_id, file.id, 'file_bytes'));
      if (!timingSafeEqual(file.sha256, digest(bytes))) throw new AdapterFailure('MANUAL_REVIEW');
      await scan(bytes);
      await storage.store(file, bytes);
    },
    'file.delete': async ({ job, run }) => {
      const file = await run(db => one(db, "SELECT object_key FROM private_files WHERE id=$1 AND status='deleted'", [job.object_id]));
      if (file) await storage.remove(file);
    }
  };
}

export function checkedUpload(req) {
  const media = req.get('Content-Type');
  if (!media || !Object.hasOwn(formats, media) || !Buffer.isBuffer(req.body)
    || req.body.length > maxFileBytes || !req.body.subarray(0, formats[media].signature.length).equals(formats[media].signature)) {
    throw new Problem(422, 'INVALID_FILE', 'Choose a PDF, JPEG or PNG up to 10 MB.');
  }
  return { media, fingerprint: digest(req.body) };
}

export async function queueFile(db, ctx, scope, settings, bytes, { media, fingerprint }, { recordId, applicationId, serviceRequestId }) {
  const key = ctx.organizationId.replaceAll('-', '') + '/' + randomBytes(32).toString('hex');
  const file = await one(db, `INSERT INTO private_files
    (organization_id,record_id,application_id,object_key,content_type,sha256,created_by,updated_by,service_request_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8) RETURNING id,status,content_type,version`,
  [ctx.organizationId,recordId ?? null,applicationId ?? null,key,media,fingerprint,ctx.actorId,serviceRequestId ?? null]);
  const envelope = seal(settings, bytes, fieldAAD(ctx.organizationId, file.id, 'file_bytes'));
  await db.query('INSERT INTO file_staging (organization_id,file_id,encrypted_bytes) VALUES ($1,$2,$3)',
    [ctx.organizationId,file.id,Buffer.from(JSON.stringify(envelope))]);
  const job = await publish(db, ctx, scope, 'file.store', file.id, 'file.store:' + file.id, { dispatch: true });
  await audit(db, ctx, 'file.staged', 'private_file', file.id,
    { changes: { ...(recordId ? { record_id: recordId } : serviceRequestId ? { service_request_id: serviceRequestId } : { application_id: applicationId }), job_id: job.job_id } });
  return { file, job_id: job.job_id };
}

export async function readCheckedFile(storage, file) {
  let missing = 0;
  for (let attempt=0; attempt<2; attempt++) {
    try {
      const bytes = await storage.read(file);
      if (Buffer.isBuffer(bytes) && bytes.length<=maxFileBytes && file.sha256.equals(digest(bytes))) return bytes;
      missing++;
    } catch (error) {
      if (error.code === 'FILE_UNAVAILABLE' || error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) missing++;
    }
    if (attempt === 0) await delay(100);
  }
  if (missing === 2) return null;
  throw new Problem(503,'STORAGE_UNAVAILABLE','File storage is temporarily unavailable. Try opening the file again.',{ retryAfter: 5 });
}

export function fileRoutes(router, secure, settings, storage, rawParser) {
  router.post('/records/:id/files', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const record = await getRecord(db, ctx, id, 'write', true);
    requireOwner(ctx, record);
    const upload = checkedUpload(req);
    const { media, fingerprint } = upload;
    const expected = wantedVersion(req);
    return idempotent(db, ctx, req, settings, 'file.stage:' + id, { media, expected, sha256: fingerprint.toString('hex') }, async () => {
      checkVersion(expected, record);
      if (record.status !== 'draft') throw new Problem(409, 'INVALID_STATE', 'Files can be added to drafts.');
      const { count } = await one(db, "SELECT count(*)::int AS count FROM private_files WHERE record_id=$1 AND status<>'deleted'", [id]);
      if (count >= 20) throw new Problem(422, 'FILE_LIMIT', 'This draft already has 20 files.');
      const body = await queueFile(db,ctx,record,settings,req.body,upload,{ recordId: id });
      return { http: 202, body };
    });
  }, { prepare: rawParser }));

  router.post('/files/:id/access', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const file = await one(db, 'SELECT record_id,object_key,status,content_type FROM private_files WHERE id=$1', [id]);
    if (!file?.record_id) throw missing('private_file', id);
    try { await getRecord(db, ctx, file.record_id, 'files'); }
    catch (error) {
      if (error.denial) error.denial = { object_type: 'private_file', object_id: id };
      throw error;
    }
    if (file.status === 'deleted') throw missing('private_file', id);
    if (file.status !== 'ready') throw new Problem(409, 'FILE_NOT_READY', 'This file is unavailable. Check its processing status.');
    let url;
    try { url = await storage.link(file); }
    catch { throw new Problem(503, 'STORAGE_UNAVAILABLE', 'File storage is temporarily unavailable.'); }
    const origin = new URL(url);
    if (!['https:', 'http:'].includes(origin.protocol) || origin.origin === settings.APP_ORIGIN
      || (settings.production && origin.protocol !== 'https:')) {
      throw new Problem(503, 'STORAGE_UNAVAILABLE', 'File storage is temporarily unavailable.');
    }
    await audit(db, ctx, 'file.access_granted', 'private_file', id, { changes: { record_id: file.record_id, expires_in: 300 } });
    return { url, expires_in: 300 };
  }));
}
