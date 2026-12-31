import { admissionsUI } from './admissions.js';

const $ = selector => document.querySelector(selector);
const view = $('#content');
const feedback = $('#feedback');
const authStatus = $('#auth-status');
const app = { user: null, challenge: null, invitation: null, tab: null, record: null, sequence: 0, fieldSequence: 0 };
const labels = {
  admissions: 'Admissions', accounts: 'Accounts', approvals: 'Approvals', jobs: 'Jobs and alerts',
  users: 'Staff accounts', audit: 'Audit history', overview: 'Overview',
  enquiries: 'Enquiries', applications: 'Applications', 'my-applications': 'My applications',
  masters: 'Campus masters', rules: 'Approved settings', reports: 'Campus reports', retention: 'Records retention'
};
const roleNames = {
  system_admin: 'System administrator', admissions: 'Admissions officer', admissions_head: 'Admissions head',
  registrar: 'Registrar', accounts: 'Accounts officer', finance_head: 'Finance head', department_head: 'Department head',
  timetable_coordinator: 'Timetable coordinator', teacher: 'Teacher', campus_admin: 'Campus administrator',
  placement: 'Placement officer', applicant: 'Applicant', student: 'Student', guardian: 'Guardian'
};

function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== null) node.setAttribute(name, value);
  }
  node.append(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

function notice(text, error = false, area = feedback) {
  area.textContent = text;
  area.dataset.error = String(error);
}

async function api(path, { method = 'GET', data, bytes, version, key, challenge } = {}) {
  const headers = {};
  if (method !== 'GET') {
    headers['X-CSRF-Token'] = challenge ?? app.user?.csrf_token ?? '';
    headers['Content-Type'] = bytes?.type ?? 'application/json';
  }
  if (version) headers['If-Match'] = '"' + version + '"';
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch('/api/v1' + path, {
    method, headers, credentials: 'same-origin',
    body: bytes ?? (data === undefined ? undefined : JSON.stringify(data))
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error?.message ?? 'The request could not be completed.');
    error.code = body.error?.code;
    error.fields = body.error?.fields;
    if (response.status === 401 && app.user) showSignIn('Your session has ended. Sign in again.');
    if (body.error?.request_id && response.status >= 500) error.message += ' Request ' + body.error.request_id + '.';
    throw error;
  }
  if (response.status === 204) return;
  if (/^(text\/csv|image\/|application\/pdf)/.test(response.headers.get('Content-Type') ?? '')) return response.blob();
  return response.json();
}

async function prepareChallenge() {
  app.challenge = (await api('/auth/csrf')).csrf_token;
  return app.challenge;
}

function readForm(form) {
  return Object.fromEntries(new FormData(form));
}

function submitForm(form, task, area = feedback) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const buttons = [...form.querySelectorAll('[type=submit]:not([disabled])')];
    form.setAttribute('aria-busy','true');
    buttons.forEach(button => { button.disabled = true; });
    for (const input of form.querySelectorAll('[aria-invalid=true]')) {
      input.removeAttribute('aria-invalid');
      const description = (input.getAttribute('aria-describedby') ?? '').split(' ').filter(id => id !== area.id).join(' ');
      if (description) input.setAttribute('aria-describedby',description);
      else input.removeAttribute('aria-describedby');
    }
    notice('', false, area);
    try { await task(readForm(form), form); }
    catch (error) {
      const fields = Object.keys(error.fields ?? {}).filter(field => field !== 'version');
      let first;
      for (const field of fields) {
        const input = form.elements.namedItem(field.split('.').at(-1));
        if (!(input instanceof HTMLElement)) continue;
        input.setAttribute('aria-invalid','true');
        if (area.id) input.setAttribute('aria-describedby',[input.getAttribute('aria-describedby'),area.id].filter(Boolean).join(' '));
        first ??= input;
      }
      notice(error.message + (fields.length ? ' Check ' + fields.join(', ').replaceAll('_',' ') + '.' : ''),true,area);
      first?.focus();
    } finally {
      form.removeAttribute('aria-busy');
      buttons.forEach(button => { button.disabled = false; });
    }
  });
  return form;
}

function action(text, run, style = '') {
  const control = element('button', { type: 'button', class: style }, text);
  control.addEventListener('click', async () => {
    control.disabled = true;
    notice('');
    try { await run(); } catch (error) { notice(error.message, true); }
    finally { control.disabled = false; }
  });
  return control;
}

function field(label, name, attributes = {}) {
  return element('label', {}, label, element('input', { name, ...attributes }));
}
function select(label, name, choices, selected) {
  const id = 'field-label-' + ++app.fieldSequence;
  return element('label', {}, element('span', { id }, label),
    element('select', { name, required: true, 'aria-labelledby': id },
      choices.map(([value, text]) => element('option', { value, selected: value === selected ? '' : null }, text))));
}
const submitButton = text => element('button', { type: 'submit', class: 'primary' }, text);
const panel = (title, ...children) => element('section', { class: 'panel' }, element('h2', {}, title), ...children);
const empty = text => element('p', { class: 'muted' }, text);
const has = capability => app.user?.permissions.includes(capability);
const state = value => element('span', { class: 'chip', 'data-state': value }, value.replaceAll('_', ' '));
const date = value => value && new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: app.user?.organization.timezone ?? 'Asia/Kolkata'
}).format(new Date(value));

function versionOptions(form, body, version) {
  const signature = JSON.stringify([body, version]);
  if (form.signature !== signature) {
    form.signature = signature;
    form.requestKey = crypto.randomUUID();
  }
  return { version, key: form.requestKey };
}

function entry(title, description, status, controls) {
  return element('article', { class: 'entry' },
    element('div', { class: 'entry-heading' }, element('h3', {}, title), status ? state(status) : null),
    description && element('p', { class: 'muted' }, description),
    controls?.length ? element('div', { class: 'controls' }, controls) : null);
}

async function appendPages(list, path, render, cursor) {
  const page = await api(path + (cursor ? (path.includes('?') ? '&' : '?') + 'cursor=' + encodeURIComponent(cursor) : ''));
  const next = page.next_cursor && action('Load more', async () => {
    await appendPages(list, path, render, page.next_cursor);
    next.remove();
  });
  list.append(...page.items.map(render), ...(next ? [next] : []));
  if (!cursor && !page.items.length) list.append(empty('No records to display.'));
}

async function loadOffice(office) {
  const list = panel('Office records');
  const [structure] = await Promise.all([api('/structure'), appendPages(list, '/records?office=' + office, row =>
    entry(row.title, 'Updated ' + date(row.updated_at), row.status,
      [action('Open', () => navigate(office, row.id))]))]);
  const tools = element('div', { class: 'stack' });
  if (office === 'accounts' && has('admissions.finance_review')) {
    const reviews = panel('Admissions payments to review');
    const reasons = {
      withdrawn_with_payment:'Applicant withdrew after payment',
      expired_with_payment:'The seat hold expired with a payment on record',
      late_payment:'Payment arrived without an active accepted seat hold',
      enrollment_conflict:'The student already has a seat in this intake'
    };
    await appendPages(reviews,'/admission-finance-reviews',row => element('article',{ class:'entry' },
      element('h3',{},row.application_no+' · '+row.campus),
      element('ul',{},row.flags.map(flag => element('li',{},reasons[flag.reason]+' · '+date(flag.opened_at))))));
    tools.append(reviews);
  }
  if (has(office + '.write')) {
    const relevantRoles = office === 'admissions' ? ['admissions','admissions_head'] : ['accounts'];
    const available = structure.departments.filter(scope => app.user.grants.some(grant => relevantRoles.includes(grant.role)
      && (!grant.campus_id || grant.campus_id === scope.campus_id) && (!grant.department_id || grant.department_id === scope.id)));
    const form = element('form', {},
      field('Record title', 'title', { required: '', minlength: 2, maxlength: 120 }),
      select('Campus and department', 'department_id', available.map(scope => [scope.id, scope.campus + ' · ' + scope.name])),
      submitButton('Create draft'));
    submitForm(form, async (data, current) => {
      const scope = available.find(row => row.id === data.department_id);
      if (!scope) throw new Error('Choose a campus and department.');
      const body = { ...data, office, campus_id: scope.campus_id };
      const record = await api('/records', { method: 'POST', data: body, ...versionOptions(current, body) });
      await navigate(office, record.id);
      notice('Draft created.');
    });
    tools.append(panel('New record', available.length ? form : empty('Your role needs a campus and department assignment.')));
  }
  if (has(office + '.export')) {
    const purposes = [['','Select a purpose'], ...['Admissions operations','Finance reconciliation','Management review','Compliance review'].map(p => [p,p])];
    const campuses = [...new Map(structure.departments.map(row => [row.campus_id, row.campus]))];
    const campus = select('Campus', 'campus_id', [['','All permitted campuses'], ...campuses]);
    campus.querySelector('select').required = false;
    const form = element('form', {}, select('Purpose', 'purpose', purposes), campus, submitButton('Download CSV'));
    submitForm(form, async data => {
      const blob = await api('/exports/records', { method: 'POST', data: { office, purpose: data.purpose,
        ...(data.campus_id && { campus_id: data.campus_id }) } });
      const link = element('a', { href: URL.createObjectURL(blob), download: 'campus-records.csv' });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      notice('Export generated and recorded.');
    });
    tools.append(panel('Export records', form));
  }
  return element('div', { class: tools.childElementCount ? 'split' : 'stack' }, list, tools.childElementCount ? tools : null);
}

async function loadRecord(office, id) {
  const record = await api('/records/' + id);
  const main = panel(record.title, entry('Record status', 'Updated ' + date(record.updated_at), record.status));
  const tools = element('div', { class: 'stack' });
  main.prepend(action('Back to records', () => navigate(office)));
  for (const approval of record.approvals) {
    main.append(entry(approval.kind === 'initial' ? 'Approval' : 'Correction',
      approval.decision_reason ?? approval.request_reason ?? ('Requested ' + date(approval.created_at)), approval.status));
  }
  const pending = record.approvals.find(approval => approval.status === 'pending' && approval.requester_id === app.user.id);
  if (record.access.history) {
    const history = panel('Record history');
    const load = action('Show history', async () => {
      await appendPages(history, '/records/' + id + '/history', row =>
        entry(row.action.replaceAll(/[._]/g, ' '), date(row.occurred_at)));
      load.remove();
    });
    history.append(load);
    tools.append(history);
  }
  if (pending && record.access.edit) {
    const form = element('form', {}, field('Withdrawal reason', 'reason', { required: '', minlength: 5, maxlength: 500 }),
      submitButton('Withdraw request'));
    submitForm(form, async data => {
      await api('/approvals/' + pending.id + '/withdraw', { method: 'POST', data, version: pending.version });
      await navigate(office, id);
      notice('Approval request withdrawn.');
    });
    tools.append(panel('Withdraw pending approval', form));
  }
  const files = panel('Private files');
  for (const file of record.attachments) {
    files.append(entry(file.content_type, 'Added ' + date(file.created_at), file.status, file.status === 'ready'
      ? [action('Get download link', async () => {
        const signed = await api('/files/' + file.id + '/access', { method: 'POST', data: {} });
        const link = element('a', { href: signed.url, class: 'button', rel: 'noreferrer' }, 'Download within five minutes');
        files.append(link);
        link.focus();
        setTimeout(() => link.remove(), signed.expires_in * 1000);
      })] : []));
  }
  if (!record.attachments.length) files.append(empty('No files have been attached.'));
  if (record.access.edit && record.status === 'draft') {
    const file = field('Choose a PDF, JPEG or PNG up to 10 MB', 'file', { type: 'file', accept: 'application/pdf,image/jpeg,image/png', required: '' });
    const form = element('form', {}, file, submitButton('Upload for scanning'));
    let selectionKey = crypto.randomUUID();
    file.addEventListener('change', () => { selectionKey = crypto.randomUUID(); });
    submitForm(form, async data => {
      if (data.file.size > 10 * 1024 * 1024) throw new Error('Choose a file up to 10 MB.');
      await api('/records/' + id + '/files', { method: 'POST', bytes: data.file, version: record.version, key: selectionKey });
      await navigate(office, id);
      notice('File queued for scanning. Check Jobs and alerts for progress.');
    });
    files.append(form);
    const edit = element('form', {}, field('Record title', 'title', { required: '', value: record.title, minlength: 2, maxlength: 120 }),
      ...privateFields(office), submitButton('Save draft'));
    submitForm(edit, async raw => {
      await api('/records/' + id, { method: 'PATCH', data: nonempty(raw), version: record.version });
      await navigate(office, id);
      notice('Draft updated.');
    });
    tools.append(panel('Edit draft', edit,
      action('Remove draft', async () => {
        if (!window.confirm('Remove this draft and its attached files?')) return;
        await api('/records/' + id, { method: 'DELETE', version: record.version });
        await navigate(office);
        notice('Draft removed.');
      }, 'danger')));
  }
  if (record.access.edit && ['draft','approved'].includes(record.status) && !record.approvals.some(row => row.status === 'pending')) {
    const { items } = await api('/records/' + id + '/approvers');
    const correcting = record.status === 'approved';
    const form = element('form', {}, select('Approver', 'approver_id', items.map(item => [item.id, item.name])),
      ...(correcting ? [field('Corrected title', 'title', { value: record.title, required: '', minlength: 2, maxlength: 120 }),
        ...privateFields(office), field('Reason', 'reason', { required: '', minlength: 5, maxlength: 500 })] : []),
      submitButton(correcting ? 'Request correction' : 'Send for approval'));
    submitForm(form, async ({ approver_id, reason, ...changes }, current) => {
      const body = correcting ? { kind: 'correction', approver_id, reason, changes: nonempty(changes) } : { kind: 'initial', approver_id };
      await api('/records/' + id + '/approvals', { method: 'POST', data: body, ...versionOptions(current, body, record.version) });
      await navigate(office, id);
      notice(correcting ? 'Correction sent for approval.' : 'Record sent for approval.');
    });
    tools.append(panel(correcting ? 'Request a correction' : 'Request approval', items.length ? form : empty('No eligible approver is assigned to this office and campus.')));
  }
  if (record.access.private_fields) files.append(action('Show protected fields', async () => {
    const data = await api('/records/' + id + '/private-fields');
    const sensitive = element('dl', {}, Object.entries(data).flatMap(([key,value]) =>
      [element('dt', {}, key.replaceAll('_',' ')), element('dd', {}, value)]));
    const previous = files.querySelector('[data-private-details]');
    previous?.remove();
    files.append(element('div', { 'data-private-details': '' },
      Object.keys(data).length ? sensitive : empty('No protected fields are stored.')));
  }));
  return element('div', { class: 'split' }, element('div', { class: 'stack' }, main, files), tools);
}

function nonempty(data) {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== ''));
}
function privateFields(office) {
  return [
    office === 'admissions'
      ? field('Last four identity digits', 'identity_digits', { pattern: '[0-9]{4}', maxlength: 4, inputmode: 'numeric' })
      : field('Bank reference', 'bank_reference', { maxlength: 64 }),
    field('Guardian phone with country code', 'guardian_phone', { type: 'tel', maxlength: 16, placeholder: '+91…' })
  ];
}

async function loadApprovals() {
  const list = panel('Awaiting your decision');
  await appendPages(list, '/approvals', row => {
    const form = element('form', {},
      select('Decision', 'decision', [['approve','Approve'],['reject','Reject']]),
      field('Decision reason (required for rejection)', 'reason', { minlength: 5, maxlength: 500 }),
      submitButton('Save decision'));
    submitForm(form, async data => {
      await api('/approvals/' + row.id + '/decision', { method: 'POST', data: nonempty(data), version: row.version });
      await navigate('approvals');
      notice('Decision saved.');
    });
    return element('div', { class: 'entry' },
      element('h3', {}, row.title),
      empty(row.kind === 'correction' ? 'Proposed title: ' + row.correction_title + ' · ' + row.request_reason : 'Initial approval'),
      action('Open record', () => navigate(row.office, row.record_id)), form);
  });
  return list;
}

async function loadJobs() {
  const list = panel('Processing history');
  await appendPages(list, '/jobs', row => entry(row.event_type.replaceAll(/[._]/g, ' '),
    row.recovery && row.status === 'failed' ? row.recovery : labels[row.office] + ' · ' + row.attempts + ' attempts',
    row.status, row.status === 'failed' && has(row.office === 'system' ? 'system.jobs' : row.office + '.write')
      && !['FILE_REJECTED','FILE_UNAVAILABLE','ADAPTER_UNCONFIGURED','MANUAL_REVIEW'].includes(row.last_error)
      ? [action('Retry job', async () => {
        await api('/jobs/' + row.id + '/retry', { method: 'POST', data: {} });
        await navigate('jobs');
        notice('Original job was requeued.');
      })] : []));
  return list;
}

function localTime(iso) {
  if (!iso) return '';
  const stamp = new Date(iso);
  return new Date(stamp.getTime() - stamp.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function manageForm(structure, user) {
  const grants = element('div', { class: 'stack' });
  const choices = [...new Map(structure.departments.map(row => [row.campus_id, row.campus]))];
  const all = [['','All permitted']];
  const department = (name, value, options) => {
    const control = select('Grant department', name, [...all, ...options.map(row => [row.id,row.name])], value ?? '');
    control.querySelector('select').required = false;
    return control;
  };
  function addGrant(grant = {}) {
    const group = element('fieldset', {},
      element('legend', {}, 'Role grant'),
      select('Role', 'role', Object.entries(roleNames), grant.role),
      select('Grant campus', 'campus', [...all,...choices], grant.campus_id ?? ''),
      department('scope', grant.department_id, structure.departments.filter(row => row.campus_id === grant.campus_id)),
      field('Access ends (your local time)', 'end', { type: 'datetime-local', value: localTime(grant.ends_at) }),
      action('Remove role grant', async () => group.remove()));
    const campus = group.querySelector('[name=campus]');
    campus.required = false;
    campus.addEventListener('change', () => group.querySelector('[name=scope]').closest('label')
      .replaceWith(department('scope', '', structure.departments.filter(item => item.campus_id === campus.value))));
    grants.append(group);
  }
  (user?.grants?.length ? user.grants : [{}]).forEach(addGrant);
  const home = select('Home department', 'department_id', [['','No department'], ...structure.departments.map(row =>
    [row.id,row.campus + ' · ' + row.name])], user?.department_id ?? '');
  home.querySelector('select').required = false;
  const form = element('form', {},
    field('Full name', 'name', { value: user?.name, required: '', minlength: 2, maxlength: 120 }),
    user ? null : field('Work email', 'email', { type: 'email', required: '', maxlength: 254 }),
    home, grants, action('Add role grant', async () => addGrant()), submitButton(user ? 'Save access' : 'Create invitation'));
  submitForm(form, async data => {
    const roleGrants = [...grants.children].map(group => ({
      role: group.querySelector('[name=role]').value,
      campus_id: group.querySelector('[name=campus]').value || null,
      department_id: group.querySelector('[name=scope]').value || null,
      ends_at: group.querySelector('[name=end]').value ? new Date(group.querySelector('[name=end]').value).toISOString() : null
    }));
    const body = { name: data.name, department_id: data.department_id || null, grants: roleGrants };
    if (user) {
      await api('/admin/users/' + user.id, { method: 'PATCH', data: body, version: user.version });
      await navigate('users');
      notice('Staff access updated.');
    } else {
      const result = await api('/admin/users', { method: 'POST', data: { ...body, email: data.email } });
      await navigate('users');
      showInvitation(result.invitation);
    }
  });
  return form;
}

function showInvitation(invitation) {
  const link = element('output', {}, invitation.url);
  const card = panel('Invitation link', empty('Share privately with the invited staff member. Expires ' + date(invitation.expires_at) + '.'),
    link, action('Copy invitation', async () => {
      await navigator.clipboard.writeText(invitation.url);
      notice('Invitation copied.');
    }));
  view.prepend(card);
  notice('Invitation created.');
}

async function loadUsers() {
  const structure = await api('/structure');
  const list = panel('Staff directory');
  const editor = panel('Invite staff', manageForm(structure));
  await appendPages(list, '/admin/users', user => entry(user.name,
    user.email + ' · ' + user.grants.map(grant => (roleNames[grant.role] ?? grant.role)
      + (grant.ends_at ? ' until ' + date(grant.ends_at) : '')).join(', '),
    user.status, user.id === app.user.id || user.status === 'disabled' ? [] : [
      action('Edit access', async () => {
        editor.replaceChildren(element('h2', {}, 'Edit access'), manageForm(structure, user));
        editor.querySelector('input').focus();
      }),
      ...(user.status === 'invited' ? [action('Replace invitation', async () => {
        const response = await api('/admin/users/' + user.id + '/invite', { method: 'POST', data: {}, version: user.version });
        await navigate('users');
        showInvitation(response.invitation);
      })] : []),
      action('Disable', async () => {
        if (!window.confirm('Disable access for ' + user.name + '?')) return;
        await api('/admin/users/' + user.id, { method: 'PATCH', data: { status: 'disabled' }, version: user.version });
        await navigate('users');
        notice('Staff access disabled.');
      }, 'danger')
    ]));
  return element('div', { class: 'split' }, list, editor);
}

async function loadAudit() {
  const list = panel('Recent activity');
  await appendPages(list, '/admin/audit', row => element('details', { class: 'entry' },
    element('summary', {}, row.action.replaceAll(/[._]/g,' ') + ' · ' + date(row.occurred_at)),
    element('p', { class: 'muted' }, 'Actor ' + row.actor_id + ' · Request ' + row.request_id),
    element('p', {}, row.object_type + (row.object_id ? ' · ' + row.object_id : '')),
    row.purpose ? element('p', {}, 'Purpose: ' + row.purpose) : null,
    element('pre', {}, JSON.stringify(row.changes, null, 2))));
  return list;
}

const admissionsScreens = admissionsUI({
  api, element, notice, field, select, submitForm, submitButton, panel, empty, action, state, entry, appendPages,
  has, navigate, currentUser: () => app.user, prepareChallenge, showWorkspace
});

function possibleTabs() {
  return [
    has('applications.own.read') && 'my-applications',
    has('enquiries.manage') && 'enquiries', has('admissions.read') && 'applications',
    has('reports.admissions.aggregate') && 'reports', has('retention.read') && 'retention',
    has('masters.manage') && 'masters', (has('rules.propose') || has('rules.approve')) && 'rules',
    has('admissions.read') && 'admissions', has('accounts.read') && 'accounts',
    (has('admissions.approve') || has('accounts.approve')) && 'approvals',
    (has('system.jobs') || has('admissions.jobs') || has('accounts.jobs')) && 'jobs',
    has('users.manage') && 'users', has('audit.read') && 'audit'
  ].filter(Boolean);
}

async function navigate(tab, record = null, focus = false) {
  const sequence = ++app.sequence;
  app.tab = tab;
  app.record = record;
  notice('');
  $('#page-title').textContent = labels[tab];
  for (const link of $('#navigation').children) {
    if (link.hash === '#' + tab) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  view.setAttribute('aria-busy','true');
  view.replaceChildren(empty('Loading…'));
  try {
    const loaders = { approvals:loadApprovals,jobs:loadJobs,users:loadUsers,audit:loadAudit,...admissionsScreens };
    const content = tab === 'overview' ? panel('Your access', empty('Your current roles have no office work in this workspace.'))
      : ['admissions','accounts'].includes(tab) ? await (record ? loadRecord(tab, record) : loadOffice(tab)) : await loaders[tab](record);
    if (sequence !== app.sequence || !app.user) return;
    view.replaceChildren(content);
    if (focus) $('#page-title').focus();
  } catch (error) {
    if (sequence !== app.sequence || !app.user) return;
    view.replaceChildren(action('Try again', () => navigate(tab, record, focus)));
    notice(error.message, true);
  } finally {
    if (sequence === app.sequence) view.removeAttribute('aria-busy');
  }
}

function showSignIn(message = '') {
  app.sequence++;
  app.user = null;
  app.record = null;
  view.replaceChildren();
  $('#layout').classList.remove('active');
  $('#rail').hidden = true;
  $('#workspace').hidden = true;
  $('#signin').hidden = false;
  $('#public-admissions').hidden = true;
  $('#public-admissions').replaceChildren();
  $('#signin-form').hidden = false;
  $('#open-public-admissions').hidden = false;
  $('#invite-form').hidden = true;
  notice(message, false, authStatus);
}

async function showWorkspace(user) {
  app.user = user;
  $('#layout').classList.add('active');
  $('#rail').hidden = false;
  $('#workspace').hidden = false;
  $('#signin').hidden = true;
  $('#public-admissions').replaceChildren();
  $('#section-label').textContent = user.roles.includes('applicant') ? 'Applicant workspace' : 'Staff workspace';
  $('#organization').textContent = user.organization.name;
  const current = possibleTabs();
  if (!current.length) current.push('overview');
  $('#navigation').replaceChildren(...current.map(tab => {
    const link = element('a', { href: '#' + tab }, labels[tab]);
    link.addEventListener('click', event => {
      event.preventDefault();
      history.replaceState(null, '', '#' + tab);
      void navigate(tab, null, true);
    });
    return link;
  }));
  $('#identity').replaceChildren(element('div', {}, element('strong', {}, user.name),
    element('div', { class: 'small' }, user.roles.map(role => roleNames[role] ?? role).join(', '))),
  action('Sign out', async () => {
    await api('/auth/logout', { method: 'POST', data: {} });
    history.replaceState(null, '', '/');
    showSignIn('Signed out.');
    $('#signin-form [name=organization]').focus();
  }));
  const hash = location.hash.slice(1);
  await navigate(current.includes(hash) ? hash : user.permissions.includes('users.manage') ? 'users' : current[0], null, true);
}

submitForm($('#signin-form'), async (data, form) => {
  const user = await api('/auth/login', { method: 'POST', data, challenge: await prepareChallenge() });
  form.reset();
  await showWorkspace(user);
}, authStatus);

submitForm($('#invite-form'), async ({ password }, form) => {
  await api('/auth/claim-invitation', { method: 'POST', data: { invitation: app.invitation, password }, challenge: await prepareChallenge() });
  app.invitation = null;
  form.reset();
  form.hidden = true;
  $('#signin-form').hidden = false;
  $('#open-public-admissions').hidden = false;
  notice('Invitation accepted. Sign in to continue.', false, authStatus);
  $('#signin-form [name=organization]').focus();
}, authStatus);

function showPublicAdmissions() {
  $('#signin-form').hidden = true;
  $('#invite-form').hidden = true;
  $('#open-public-admissions').hidden = true;
  const area = $('#public-admissions');
  area.hidden = false;
  notice('',false,authStatus);
  history.replaceState(null,'','#apply');
  admissionsScreens.publicStart(area,() => {
    history.replaceState(null,'','/');
    showSignIn();
    $('#signin-form [name=organization]').focus();
  },authStatus);
}

$('#open-public-admissions').addEventListener('click',showPublicAdmissions);

function showInvitationClaim() {
  if (!location.hash.startsWith('#invite=') || app.user) return false;
  app.invitation = location.hash.slice(8);
  history.replaceState(null, '', '/');
  $('#signin-form').hidden = true;
  $('#invite-form').hidden = false;
  $('#open-public-admissions').hidden = true;
  $('#public-admissions').hidden = true;
  $('#invite-form input').focus();
  notice('',false,authStatus);
  return true;
}

window.addEventListener('hashchange',showInvitationClaim);
if (!showInvitationClaim()) {
  try { await showWorkspace(await api('/me')); }
  catch (error) {
    showSignIn(error.code === 'SESSION_REQUIRED' ? '' : error.message);
    if (location.hash === '#apply') showPublicAdmissions();
  }
}
