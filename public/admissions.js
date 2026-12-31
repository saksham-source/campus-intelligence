import { admissionDecisionUI, applicationStages } from './admission-decisions.js';

const documentNames = {
  mark_sheet:'Mark sheet', photo:'Applicant photo', identity:'Non-Aadhaar identification', transfer_certificate:'Transfer certificate'
};
const channelNames = { public:'Public form', call:'Phone call', walk_in:'Walk-in' };
const phone = { type:'tel', inputmode:'tel', pattern:'(\\+91[ \\-]?)?[6-9][0-9]{9}', maxlength:14 };
const birth = { type:'date', min:'1900-01-01' };
const numbers = { type:'number', min:0, max:100, step:'0.01' };
const reasonField = { required:'', minlength:5, maxlength:500 };
const range = { type:'number', required:'', min:1 };

function rememberDraft(user, id) {
  try {
    const key = 'ci-draft:' + user.id;
    if (id) sessionStorage.setItem(key,id);
    else if (id === null) sessionStorage.removeItem(key);
    return sessionStorage.getItem(key);
  } catch { return null; }
}

export function admissionsUI(ui) {
  const { api, element:el, notice, field, select, submitForm, submitButton, panel, empty, action, state,
    entry, appendPages, has, navigate, currentUser, prepareChallenge, showWorkspace } = ui;

  const dropdown = (label,name,items,selected) => select(label,name,[['', 'Choose ' + label.toLowerCase()],...items],selected);
  const group = (title, ...fields) => el('fieldset',{},el('legend',{},title),fields);
  const stacked = (...nodes) => el('div',{ class:'stack' },nodes);
  const controls = (...nodes) => el('div',{ class:'controls' },nodes);
  const textArea = (label,name,attrs={}) => el('label',{},label,el('textarea',{ name,rows:3,...attrs }));
  const checkbox = (label, name, required=false) => el('label',{ class:'choice' },
    el('input',{ type:'checkbox',name,required:required ? '' : null }),label);
  const details = (label,...nodes) => el('details',{},el('summary',{},label),nodes);
  const nameField = (value, required = false) => field('Name on certificate','full_name',
    { value,required:required ? '' : null,minlength:2,maxlength:120,autocomplete:'off' });
  const intakeChoices = items => items.map(i => [i.id,i.campus+' · '+i.name]);
  const intakes = async query => (await api('/intakes'+query)).items;
  const back = (tab,label) => action(label,() => navigate(tab,null,true));
  const refresh = (tab,id) => navigate(tab,id,true);
  const styles = { class:'table-wrap' };
  const docTitle = name => documentNames[name] ?? name;
  const dateOnly = value => value?.slice(0,10);
  const when = value => value && new Intl.DateTimeFormat('en-IN',{ dateStyle:'medium',timeStyle:'short',
    timeZone:currentUser()?.organization.timezone ?? 'Asia/Kolkata' }).format(new Date(value));

  function table(headers, rows) {
    return el('div',styles,el('table',{ class:'data-table' },el('thead',{},el('tr',{},
      headers.map(header => el('th',{ scope:'col' },header)))),
    el('tbody',{},rows.map(row => el('tr',{},row.map(value => el('td',{},value)))))));
  }

  const decisions = admissionDecisionUI({ ...ui,table,details,checkbox,textArea,when,refresh });

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    el('a',{ href:url,download:filename }).click();
    setTimeout(() => URL.revokeObjectURL(url),1500);
  }

  function sampleCard() {
    const canvas = el('canvas',{ width:720,height:420,role:'img',
      'aria-label':'Sample usable image of a synthetic ID. All corners and text are clearly visible.' });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e5e9df';
    ctx.fillRect(0,0,720,420);
    ctx.fillStyle = '#fffefa';
    ctx.fillRect(45,40,630,340);
    ctx.strokeStyle = '#276458';
    ctx.lineWidth = 4;
    ctx.strokeRect(45,40,630,340);
    ctx.fillStyle = '#19473e';
    ctx.fillRect(47,42,626,91);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 29px system-ui';
    ctx.fillText('MALWA DEMO IDENTIFICATION',75,99);
    ctx.fillStyle = '#163b33';
    ctx.fillText('Riya Verma',75,205);
    ctx.font = '23px system-ui';
    ctx.fillText('Training ID  CI-DEMO-0187',75,254);
    ctx.fillText('Synthetic sample • No official validity',75,326);
    return el('figure',{ class:'photo-example' },canvas,
      el('figcaption',{},'Keep the full document in frame, with each corner and line clearly visible.'),
      action('Download sample ID',() => new Promise(resolve => canvas.toBlob(blob => {
        if (blob) download(blob,'synthetic-campus-id.png');
        resolve();
      }))));
  }

  function publicStart(container, showStaff, feedback) {
    const slug = el('form',{},el('h1',{ tabindex:'-1' },'Admissions'),
      field('Organization','organization',{ required:'',pattern:'[a-z0-9][a-z0-9\\-]{0,62}' }),
      submitButton('Find open intakes'));
    const options = stacked();
    submitForm(slug,async ({ organization }) => {
      const result = await api('/public/'+organization+'/intakes');
      options.replaceChildren();
      if (result.items.length) {
        const enquiry = el('form',{},dropdown('Intake','intake_id',intakeChoices(result.items)),nameField(null,true),
          field('Mobile','mobile',{ ...phone,required:'' }),field('Birth date','birth_date',birth),submitButton('Send enquiry'));
        submitForm(enquiry,async ({ birth_date,...data }) => {
          const response = await api('/public/'+organization+'/enquiries',{ method:'POST',challenge:await prepareChallenge(),
            data:{ ...data,...(birth_date && { birth_date }) } });
          enquiry.reset();
          notice('Enquiry received. Your reference is '+response.reference+'.',false,feedback);
        },feedback);
        options.append(details('Make an enquiry',enquiry));
      } else options.append(empty('There are no open intakes for this organization.'));
      if (!result.demo_mobile_available) return;
      const start = el('form',{},field('Seed applicant mobile','mobile',{ ...phone,required:'',autocomplete:'off' }),
        submitButton('Get verification code'),el('p',{ class:'muted' },'Demo applicants can use 9000000187 or 9000000188.'));
      const verification = stacked();
      submitForm(start,async ({ mobile }) => {
        const response = await api('/auth/mobile/start',{ method:'POST',data:{ organization,mobile },
          challenge:await prepareChallenge() });
        const verify = el('form',{},
          el('p',{},response.demo_code ? 'Demo verification code '+response.demo_code+'. It expires in five minutes.'
            : 'Enter the verification code for your mobile.'),
          field('Verification code','code',{ inputmode:'numeric',pattern:'[0-9]{6}',maxlength:6,required:'',autocomplete:'one-time-code' }),
          submitButton('Continue to applications'));
        submitForm(verify,async ({ code }) => {
          const user = await api('/auth/mobile/verify',{ method:'POST',data:{ organization,mobile,challenge_id:response.challenge_id,code },
            challenge:await prepareChallenge() });
          verification.replaceChildren();
          await showWorkspace(user);
        },feedback);
        verification.replaceChildren(verify);
        verify.elements.code.focus();
      },feedback);
      options.append(details('Applicant mobile sign-in',start,verification));
    },feedback);
    container.replaceChildren(stacked(slug,options,action('Back to staff sign-in',showStaff)));
    slug.querySelector('h1').focus();
  }

  async function applicationList(own) {
    const tab = own ? 'my-applications' : 'applications';
    const rows = el('div');
    const list = panel(own ? 'Saved applications' : 'Applications by campus');
    const load = async query => {
      rows.replaceChildren();
      await appendPages(rows,'/applications'+query,row => entry(row.full_name ?? row.application_no,
        [row.application_no,row.campus,row.intake].filter(Boolean).join(' · '),row.status,
        [action('Open application',() => refresh(tab,row.id))]));
    };
    if (!own) {
      const stages = select('Stage','status',[['','All stages'],...applicationStages
        .map(stage => [stage,stage.replaceAll('_',' ')])]);
      stages.querySelector('select').required = false;
      const filters = el('form',{ class:'compact-form' },field('Find name or application number','q',{ minlength:2,maxlength:120 }),
        stages,submitButton('Filter'));
      submitForm(filters,async data => {
        const params = new URLSearchParams(Object.entries(data).filter(([,v]) => v));
        await load(params.size ? '?'+params : '');
      });
      list.append(filters);
    }
    list.append(rows);
    await load(own ? '?own=true' : '');
    const sections = [];
    if (own) {
      const recent = rememberDraft(currentUser());
      if (recent) sections.push(panel('Resume your work',action('Continue last saved draft',async () => {
        try {
          const row = await api('/applications/'+recent);
          await refresh(tab,row.id);
        } catch (error) {
          if (error.code !== 'NOT_FOUND') throw error;
          rememberDraft(currentUser(),null);
          await refresh(tab,null);
          notice('This saved draft is no longer available.');
        }
      },'primary')));
    }
    sections.push(list);
    if ((own && has('applications.own.create')) || (!own && has('applications.manage'))) {
      const items = (await intakes(own ? '?own=true' : '')).filter(i => i.is_open);
      if (items.length) {
        const form = el('form',{},dropdown('Intake','intake_id',intakeChoices(items)),nameField(),
          field('Birth date','birth_date',birth),
          own ? empty('Enter your birth date to recover a draft that admissions started for your verified mobile.') :
            field('Applicant mobile','mobile',phone),submitButton('Start or recover draft'));
        submitForm(form,async ({ intake_id,full_name,birth_date,mobile }) => {
          const data = { intake_id,...(full_name && { full_name }),...(birth_date && { birth_date }),...(mobile && { mobile }) };
          if (form.draftSignature !== JSON.stringify(data)) {
            form.draftSignature = JSON.stringify(data);
            form.draftKey = crypto.randomUUID();
          }
          const app = await api('/applications',{ method:'POST',data,key:form.draftKey });
          await refresh(tab,app.id);
        });
        sections.push(panel('Start an application',form));
      }
    }
    return stacked(...sections);
  }

  function draftForm(app, tab, own) {
    const addr = app.address ?? {};
    const contact = app.contact ?? {};
    const category = select('Category','category',[['','Select a category'],...app.categories.map(value =>
      [value,value.replaceAll('_',' ')])],app.category);
    category.querySelector('select').required = false;
    const form = el('form',{ autocomplete:'off' },
      nameField(app.full_name),field('Birth date','birth_date',{ ...birth,value:app.birth_date,max:app.today }),
      field('Class 12 result (%)','result',{ ...numbers,value:app.result }),
      category,
      group('Home address',
        field('Street address','line',{ value:addr.line,minlength:4,maxlength:240 }),
        el('div',{ class:'form-pair' },field('City','city',{ value:addr.city,maxlength:120 }),
          field('State','region',{ value:addr.state,maxlength:120 })),
        field('PIN code','pin',{ value:addr.pin,inputmode:'numeric',pattern:'[1-9][0-9]{5}',maxlength:6 })),
      group('Guardian or fee-verification contact',
        el('p',{ class:'muted' },'Applicants under 18 must provide a guardian. Adult applicants can designate a fee-verification contact.'),
        field('Contact name','contact_name',{ value:contact.name,minlength:2,maxlength:120 }),
        field('Relationship','relation',{ value:contact.relation,minlength:2,maxlength:120 }),
        field('Contact mobile','contact_mobile',{ ...phone,value:contact.mobile })),
      controls(submitButton('Save draft'),own ? el('button',{ type:'submit',value:'complete' },'Save and submit') : null));
    let submitAfterSave = false;
    form.addEventListener('submit',event => { submitAfterSave = event.submitter?.value === 'complete'; });
    let version = app.version;
    submitForm(form,async data => {
      const addressFields = [data.line,data.city,data.region,data.pin];
      const contactFields = [data.contact_name,data.relation,data.contact_mobile];
      if (addressFields.some(Boolean) && !addressFields.every(Boolean)) throw new Error('Complete every address field to save the address.');
      if (contactFields.some(Boolean) && !contactFields.every(Boolean)) throw new Error('Complete every contact field to save the contact.');
      const payload = { full_name:data.full_name || null,birth_date:data.birth_date || null,
        result:data.result === '' ? null : Number(data.result),category:data.category || null,
        address:data.line ? { line:data.line,city:data.city,state:data.region,pin:data.pin } : null,
        contact:data.contact_name ? { name:data.contact_name,relation:data.relation,mobile:data.contact_mobile } : null };
      const saved = await api('/applications/'+app.id,{ method:'PATCH',data:payload,version });
      version = saved.version;
      if (submitAfterSave) await api('/applications/'+app.id+'/submit',{ method:'POST',data:{},version });
      await refresh(tab,app.id);
      notice(submitAfterSave ? 'Application submitted.' : 'Draft saved on the server.');
    });
    return form;
  }

  function preview(doc, title, tab, appId) {
    const area = el('div',{ class:'document-preview',role:'status' });
    const control = action(doc.content_type === 'application/pdf' ? 'Download '+title+' PDF' : 'Preview '+title,async () => {
      area.textContent = 'Opening file…';
      try {
        const blob = await api('/application-documents/'+doc.id+'/content');
        if (doc.content_type === 'application/pdf') {
          download(blob,'admissions-document.pdf');
          area.textContent = 'PDF downloaded.';
          return;
        }
        const url = URL.createObjectURL(blob);
        const image = el('img',{ src:url,alt:title+' uploaded with the application' });
        image.addEventListener('load',() => URL.revokeObjectURL(url),{ once:true });
        image.addEventListener('error',() => { URL.revokeObjectURL(url); area.textContent='This image could not be displayed.'; },{ once:true });
        area.replaceChildren(image);
      } catch (error) {
        if (error.code === 'REUPLOAD_REQUIRED') await refresh(tab,appId);
        else area.textContent = 'The file could not be opened.';
        notice(error.message,true);
      }
    });
    return el('div',{},control,area);
  }

  function documentDecision(doc, app, tab, canVerify) {
    const title = docTitle(doc.kind);
    const verify = el('form',{},field('Name on the '+title.toLowerCase(),'certificate_name',
      { value:app.full_name,required:doc.kind==='mark_sheet' ? '' : null,minlength:2,maxlength:120 }),
    field('Issue date','issue_date',{ type:'date',max:app.today }),
    doc.kind==='mark_sheet' ? field('Result on mark sheet (%)','result',{ ...numbers,required:'' }) : null,
    doc.kind==='mark_sheet' ? select('Completion','passed',[['','Choose completion'],['true','Passed'],['false','Did not pass']]) : null,
    doc.kind==='identity' ? field('Last four identity digits','identity_last_four',{ inputmode:'numeric',pattern:'[0-9]{4}',maxlength:4,required:'' }) : null,
    checkbox('I compared the names and confirmed any difference','name_comparison_confirmed'),submitButton('Verify document'));
    submitForm(verify,async data => {
      const fields = Object.fromEntries(Object.entries(data).filter(([,value]) => value !== ''));
      if ('result' in fields) fields.result=Number(fields.result);
      if ('passed' in fields) fields.passed=fields.passed==='true';
      fields.name_comparison_confirmed = data.name_comparison_confirmed === 'on';
      try {
        await api('/application-documents/'+doc.id+'/decision',{ method:'POST',data:{ decision:'verified',fields },version:doc.version });
      } catch (error) {
        if (error.code === 'REUPLOAD_REQUIRED') await refresh(tab,app.id);
        throw error;
      }
      await refresh(tab,app.id);
      notice(title+' verified.');
    });
    const returned = el('form',{},textArea('Explain what the applicant needs to fix','reason',reasonField),submitButton('Return document'));
    submitForm(returned,async ({ reason }) => {
      await api('/application-documents/'+doc.id+'/decision',{ method:'POST',data:{ decision:'returned',reason },version:doc.version });
      await refresh(tab,app.id);
      notice(title+' returned with instructions.');
    });
    return stacked(canVerify ? verify : null,details('Return for replacement',returned));
  }

  function uploadForm(kind, doc, app, tab) {
    const form = el('form',{},field(doc ? 'Replacement file' : docTitle(kind)+' file','file',
      { type:'file',required:'',accept:'.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png' }),
      submitButton(doc ? 'Upload replacement' : 'Upload file'));
    submitForm(form,async ({ file }) => {
      if (file.size>10*1024*1024) throw new Error('Choose a file up to 10 MB.');
      const signature = [file.name,file.size,file.lastModified].join(':');
      if (form.fileSignature !== signature) {
        form.fileSignature = signature;
        form.fileKey = crypto.randomUUID();
      }
      await api('/applications/'+app.id+'/documents/'+kind,{ method:'POST',bytes:file,key:form.fileKey });
      await refresh(tab,app.id);
      notice('Upload received. The file will open after it passes the scan.');
    });
    return form;
  }

  function documents(app, tab, own) {
    const canUpload = !app.anonymized && !app.deadline_passed && ['draft','submitted','in_review'].includes(app.status)
      && (own ? has('applications.own.upload') : has('applications.manage'));
    const rows = app.checklist.map(kind => {
      const doc = app.documents.find(item => item.kind===kind);
      const label = docTitle(kind);
      const canVerify = doc?.status==='uploaded';
      const review = (canVerify || doc?.status==='verified') && !app.deadline_passed && has('documents.decide')
        && ['submitted','in_review','eligible','not_eligible'].includes(app.status);
      return el('article',{ class:'entry' },el('div',{ class:'entry-heading' },el('h3',{},label),state(doc?.status ?? 'missing')),
        doc?.return_reason ? el('p',{},doc.return_reason) : null,
        doc?.photo_guidance ? details('Example of a clear photo',el('p',{},doc.photo_guidance),sampleCard()) : null,
        doc?.processing_error ? el('p',{ class:'error' },doc.processing_error==='FILE_REJECTED'
          ? 'The scan rejected this file. Upload a safe copy.' : 'Storage or scanning could not finish. Refresh to check status or upload again if it failed.') : null,
        doc?.status==='unavailable' ? empty('Upload a replacement so staff can verify it.') : null,
        doc?.reviewed_at ? empty([doc.verifier,when(doc.reviewed_at),doc.identity_last_four && 'ID ending '+doc.identity_last_four].filter(Boolean).join(' · ')) : null,
        doc?.can_open || review ? el('div',{ class:'document-grid' },
          doc.can_open ? preview(doc,label,tab,app.id) : null, review ? documentDecision(doc,app,tab,canVerify) : null) : null,
        doc?.status==='pending' ? action('Refresh file status',() => refresh(tab,app.id)) : null,
        canUpload && (!doc || doc.can_upload) ? uploadForm(kind,doc,app,tab) : null,
        canUpload && kind==='identity' && !doc ? details('Synthetic ID for the demo',sampleCard()) : null);
    });
    const history = app.document_history.length ? details('Previous uploads',...app.document_history.map(doc =>
      entry(docTitle(doc.kind),[when(doc.created_at),doc.decision,doc.verifier,doc.return_reason].filter(Boolean).join(' · '),
        doc.status,doc.can_open ? [preview(doc,docTitle(doc.kind),tab,app.id)] : []))) : null;
    return panel('Document checklist',empty('PDF, JPEG or PNG, up to 10 MB per file.'),rows,history);
  }

  async function applicationDetail(id, own) {
    const tab = own ? 'my-applications' : 'applications';
    const app = await api('/applications/'+id);
    if (own && app.status==='draft') rememberDraft(currentUser(),app.id);
    else if (own && rememberDraft(currentUser())===app.id) rememberDraft(currentUser(),null);
    const contact = app.contact && [app.contact.name,app.contact.relation,app.contact.mobile].join(' · ');
    const summary = panel(app.full_name ?? app.application_no,
      controls(state(app.status),back(tab,'Back to applications')),
      el('p',{ class:'muted' },app.application_no),el('p',{},app.next_action),
      app.rejection_reason ? el('p',{},app.rejection_reason) : null,
      app.information_request && ['in_review','submitted'].includes(app.status) ? el('p',{},app.information_request) : null,
      app.closure_reason ? el('p',{},app.closure_reason) : null,
      app.closure_deadline ? el('p',{},'Deadline passed '+when(app.closure_deadline)) : null,
      ['draft','submitted','in_review'].includes(app.status) ? el('p',{ class:'muted' },
        'Submit by '+app.submission_due_on+' · Documents due '+app.documents_due_on) : null,
      app.merge_reason ? el('p',{},app.merge_reason) : null,
      app.merged_into ? action('Open primary application',() => refresh(tab,app.merged_into)) : null,
      app.merged_applications.length ? details('Merged application histories',el('ul',{},app.merged_applications.map(item =>
        el('li',{},action(item.application_no,() => refresh(tab,item.id)))))) : null);
    const canEdit = app.status==='draft' && app.is_open && (own ? has('applications.own.edit') : has('applications.manage'));
    const record = canEdit ? panel('Application details',draftForm(app,tab,own))
      : panel('Application details',table(['Detail','Submitted value'],[
        ['Birth date',dateOnly(app.birth_date)],['Mobile',app.mobile],['Result',app.result],['Category',app.category],
        ['Address',app.address && Object.values(app.address).join(', ')],['Contact',contact]
      ]));
    if (app.status==='draft' && !app.is_open) record.append(empty('This intake is closed for draft changes and submission.'));
    if (has('applications.manage') && !app.merged_into && !app.anonymized) {
      const area = stacked();
      summary.append(action('Check duplicate applications',async () => {
        const search = await api('/applications/'+id+'/duplicates');
        area.replaceChildren(empty(search.items.length ? 'Compare these matches with the current application.' : 'No matching applications.'));
        for (const match of search.items) {
          const merge = el('form',{},textArea('Reason for joining these histories','reason',reasonField),
            checkbox('Keep '+app.application_no+' as the primary record','confirm',true),submitButton('Join application histories'));
          submitForm(merge,async ({ reason }) => {
            await api('/applications/'+id+'/merge',{ method:'POST',version:app.version,
              data:{ duplicate_id:match.id,duplicate_version:match.version,reason } });
            await refresh(tab,id);
          });
          area.append(el('article',{ class:'entry' },el('h3',{},match.full_name ?? match.application_no),
            el('p',{},[match.application_no,match.birth_date,match.mobile,match.status].filter(Boolean).join(' · ')),
            action('Open '+match.application_no,() => refresh(tab,match.id)),details('Join with this application',merge)));
        }
      }),area);
    }
    return stacked(summary,decisions.render(app,tab,own),el('div',{ class:'application-layout' },record,documents(app,tab,own)));
  }

  async function enquiries(id) {
    if (id) return enquiryDetail(id);
    const list = panel('Enquiry queue');
    await appendPages(list,'/enquiries',row => entry(row.full_name,
      [row.campus,channelNames[row.channel],'Follow up '+row.next_contact,row.owner,row.has_duplicates && 'Possible duplicate'].filter(Boolean).join(' · '),
      null,[action('Open enquiry',() => refresh('enquiries',row.id))]));
    const items = await intakes('?purpose=enquiries.manage');
    const form = el('form',{},dropdown('Intake','intake_id',intakeChoices(items)),nameField(null,true),
      field('Mobile','mobile',{ ...phone,required:'' }),field('Birth date','birth_date',birth),
      select('Source','channel',[['call','Phone call'],['walk_in','Walk-in']]),
      field('Next follow-up date','next_contact',{ type:'date',required:'' }),submitButton('Record enquiry'));
    submitForm(form,async ({ birth_date,...data }) => {
      const row = await api('/enquiries',{ method:'POST',data:{ ...data,...(birth_date && { birth_date }) } });
      await refresh('enquiries',row.id);
    });
    return el('div',{ class:'split' },list,panel('New enquiry',form));
  }

  async function enquiryDetail(id) {
    const row = await api('/enquiries/'+id);
    const summary = panel(row.full_name ?? 'Enquiry',
      back('enquiries','Back to enquiries'),
      el('p',{},[channelNames[row.channel],row.mobile,row.birth_date,'Follow up '+row.next_contact].filter(Boolean).join(' · ')),
      row.merge_reason ? el('p',{},row.merge_reason) : null,
      row.merged_into ? action('Open primary enquiry',() => refresh('enquiries',row.merged_into)) : null);
    if (!row.merged_into && !row.anonymized) {
      const owner = dropdown('Owner','owner_id',row.owners.map(staff => [staff.id,staff.name]),row.owner_id);
      const follow = el('form',{},owner,field('Next follow-up date','next_contact',{ type:'date',required:'',value:row.next_contact }),
        field('Birth date','birth_date',{ ...birth,value:row.birth_date,readonly:row.application ? '' : null }),submitButton('Save follow-up'));
      submitForm(follow,async ({ birth_date,next_contact,owner_id }) => {
        await api('/enquiries/'+id+'/follow-up',{ method:'PATCH',version:row.version,
          data:{ next_contact,owner_id,...(!row.application && birth_date && { birth_date }) } });
        await refresh('enquiries',id);
      });
      summary.append(details('Update follow-up or birth date',follow));
      const convert = action(row.application ? 'Open '+row.application.application_no : 'Open or create linked application',async () => {
        const linked = await api('/enquiries/'+id+'/convert',{ method:'POST',data:{ reviewed_matches:true },version:row.version });
        await refresh('applications',linked.id);
      },'primary');
      const needsReview = !row.application && row.duplicates.some(match => match.intake_id===row.intake_id);
      summary.append(needsReview ? details('Continue after comparing possible duplicates',convert) : convert);
    }
    const matches = panel('Possible duplicates',row.duplicates.length ? null : empty('No matching enquiries in your authorized campuses.'));
    for (const match of row.duplicates) {
      const eligible = !row.merged_into && !row.application && !row.anonymized && match.intake_id===row.intake_id;
      const form = el('form',{},textArea('Reason for joining these enquiries','reason',reasonField),
        checkbox('Keep the current enquiry owner and follow-up date','confirm',true),submitButton('Join enquiry histories'));
      if (eligible) submitForm(form,async ({ reason }) => {
        await api('/enquiries/'+id+'/merge',{ method:'POST',version:row.version,
          data:{ duplicate_id:match.id,duplicate_version:match.version,reason } });
        await refresh('enquiries',id);
      });
      matches.append(el('article',{ class:'entry' },el('h3',{},match.full_name),
        el('p',{},[match.campus,match.programme,match.mobile,match.birth_date,match.owner,'Follow up '+match.next_contact].filter(Boolean).join(' · ')),
        action('Open matching enquiry',() => refresh('enquiries',match.id)),
        eligible ? details('Join with this enquiry',form) : null));
    }
    const history = panel('Enquiry history',table(['Name','Source','Owner','Next follow-up'],row.history.map(item =>
      [item.full_name,channelNames[item.channel],item.owner,item.next_contact])),
    row.activity.length ? details('Activity',el('ol',{},row.activity.map(item => el('li',{},
      item.action.split('.').at(-1).replaceAll('_',' ')+' · '+when(item.occurred_at))))) : null);
    return stacked(el('div',{ class:'split' },summary,matches),history);
  }

  const masterNames = {
    campuses:'Campuses',departments:'Departments',programmes:'Programmes',intakes:'Intakes',
    sections:'Sections',rooms:'Rooms',courses:'Courses'
  };

  async function masters() {
    const records = await api('/masters');
    const tabs = el('div',{ class:'controls' });
    const output = stacked();
    const names = (table,id) => records[table].find(row => row.id===id)?.name ?? '';
    const choices = table => records[table].map(row => [row.id,[names('campuses',row.campus_id),row.name].filter(Boolean).join(' · ')]);
    function render(kind) {
      const rows = records[kind].map(row => [row.name,names('campuses',row.campus_id),row.code ?? (row.capacity ? String(row.capacity) :
        row.starts_on ? dateOnly(row.starts_on) : '')]);
      const name = field('Name','name',{ required:'',minlength:2,maxlength:120 });
      const code = field('Code','code',{ required:'',maxlength:30,pattern:'[A-Z0-9][A-Z0-9_\\-]{0,29}' });
      const parent = (title,key,table) => dropdown(title,key,choices(table));
      const capacity = field('Capacity','capacity',{ ...range,max:100000 });
      const pickDocs = Object.entries(documentNames).map(([value,label]) => {
        const choice = checkbox(label,value);
        choice.querySelector('input').checked = true;
        return choice;
      });
      const formFields = {
        campuses:[name],departments:[parent('Campus','campus_id','campuses'),name],
        programmes:[parent('Department','department_id','departments'),code,name],
        intakes:[parent('Programme','programme_id','programmes'),name,
          field('Intake starts','starts_on',{ type:'date',required:'' }),
          field('Applications open','opens_on',{ type:'date',required:'' }),
          field('Submission deadline','closes_on',{ type:'date',required:'' }),
          field('Document completion deadline','documents_due_on',{ type:'date',required:'' }),
          checkbox('Publish for applications','public_open'),group('Required documents',...pickDocs)],
        sections:[parent('Intake','intake_id','intakes'),name,capacity],
        rooms:[parent('Campus','campus_id','campuses'),name,select('Room type','kind',[['classroom','Classroom'],['lab','Lab']]),capacity],
        courses:[parent('Programme','programme_id','programmes'),code,name]
      };
      // Inputs are unique to the chosen form. Shared controls are created as nodes before mounting that form.
      const form = el('form',{},formFields[kind],submitButton('Add '+{
        campuses:'campus',departments:'department',programmes:'programme',intakes:'intake',sections:'section',rooms:'room',courses:'course'
      }[kind]));
      submitForm(form,async data => {
        if (kind==='intakes') {
          data.public_open=data.public_open==='on';
          data.checklist=Object.keys(documentNames).filter(value => data[value]==='on');
          for (const value of Object.keys(documentNames)) delete data[value];
        }
        if (data.capacity) data.capacity=Number(data.capacity);
        const row = await api('/masters/'+kind,{ method:'POST',data });
        records[kind].push(row);
        render(kind);
        notice(row.name+' added.');
      });
      const third = { programmes:'Code',intakes:'Start date',sections:'Capacity',rooms:'Capacity',courses:'Code' }[kind];
      const visible = kind==='campuses' ? [0] : third ? [0,1,2] : [0,1];
      output.replaceChildren(el('div',{ class:'split' },panel(masterNames[kind],
        rows.length ? table(visible.map(i => ['Name','Campus',third][i]),rows.map(row => visible.map(i => row[i])))
          : empty('No records in your scope.')),
      has('masters.manage') ? panel('Add a record',form) : null));
      for (const control of tabs.children) control.setAttribute('aria-pressed',String(control.textContent===masterNames[kind]));
    }
    tabs.append(...Object.entries(masterNames).map(([kind,label]) => action(label,() => render(kind))));
    render('programmes');
    return stacked(tabs,output);
  }

  const ruleNames = { eligibility:'Eligibility',category:'Categories',reservation:'Reservation',fee:'Fees',
    rejected_application:'Rejected application retention',student:'Student retention',fee_record:'Fee record retention' };

  async function rules() {
    const [records,master] = await Promise.all([api('/settings/rules'),has('rules.propose') ? api('/masters') : null]);
    const list = panel('Rule versions');
    function card(row) {
      const scope = row.programme ? [row.campus,row.programme].join(' · ') : 'Organization';
      const attrs = [scope,'Effective '+row.effective_on,row.demo_only && 'Synthetic fixture'].filter(Boolean);
      const form = el('form',{},field('Approval evidence reference','approval_reference',reasonField),submitButton('Approve version'));
      submitForm(form,async data => {
        await api('/settings/rules/'+row.id+'/approve',{ method:'POST',data,version:row.version });
        await refresh('rules',null);
        notice('Rule version approved.');
      });
      const create = has('rules.approve') && !row.approved_at && row.created_by!==currentUser().id;
      const facts = Object.entries(row.terms).map(([key,value]) => [key.replaceAll('_',' '),Array.isArray(value)
        ? value.map(item => typeof item === 'string' ? item : Object.values(item).join(' · ')).join(', ') : String(value)]);
      return el('article',{ class:'entry' },el('div',{ class:'entry-heading' },el('h3',{},ruleNames[row.kind]),
        state(row.approved_at ? 'approved' : 'pending')),el('p',{},attrs.join(' · ')),
      details('Source and configured values',el('p',{},row.source),
        row.approval_reference ? el('p',{},'Approval reference '+row.approval_reference) : null,table(['Setting','Value'],facts)),
      create ? details('Approve independently',form) : null);
    }
    list.append(...records.items.map(card));
    let cursor = records.next_cursor;
    if (cursor) {
      const more = action('Load more rule versions',async () => {
        const page = await api('/settings/rules?after='+cursor);
        cursor = page.next_cursor;
        more.before(...page.items.map(card));
        if (!cursor) more.remove();
      });
      list.append(more);
    }
    if (!master) return list;
    const chooser = select('Rule type','kind',Object.entries(ruleNames));
    const groupFields = stacked();
    const form = el('form',{},chooser,groupFields,
      field('Effective date','effective_on',{ type:'date',required:'' }),
      textArea('Source or approved policy reference','source',reasonField),submitButton('Propose rule version'));
    const kindControl = chooser.querySelector('select');
    const programmes = master.programmes.map(row => [row.id,master.campuses.find(c => c.id===row.campus_id)?.name+' · '+row.name]);
    function fieldsFor(kind) {
      const configs = {
        eligibility:()=>[
          field('Minimum age at intake start','minimum_age',{ ...range,max:100 }),
          field('Maximum age at intake start','maximum_age',{ ...range,max:120 }),
          field('Minimum result (%)','minimum_result',{ ...numbers,required:'' }),
          checkbox('Require a passing result','requires_pass')
        ],
        category:()=>[field('Category codes, separated by commas','codes',{ required:'',maxlength:500,placeholder:'general, reserved' })],
        reservation:()=>[textArea('Reservation shares, one category and percentage per line','shares',
          { maxlength:1000,placeholder:'reserved, 15' })],
        fee:()=>[textArea('Fee lines, one label and rupee amount per line','lines',
          { required:'',maxlength:2000,placeholder:'First instalment, 12500' })]
      };
      groupFields.replaceChildren(...(configs[kind] ? [dropdown('Programme','programme_id',programmes),...configs[kind]()]
        : [field('Retention period in months','months',{ ...range,max:1200 })]));
    }
    fieldsFor(kindControl.value);
    kindControl.addEventListener('change',() => fieldsFor(kindControl.value));
    const dataLines = value => value.trim().split('\n').filter(line => line.trim()).map(line => {
      const chunks = line.split(',');
      if (chunks.length!==2 || !chunks[0].trim() || !chunks[1].trim() || !Number.isFinite(Number(chunks[1]))) {
        throw new Error('Enter a name or code and a number separated by a comma on each line.');
      }
      return [chunks[0].trim(),Number(chunks[1])];
    });
    submitForm(form,async ({ kind,effective_on,source,programme_id,...data }) => {
      const settings = {
        eligibility:()=>({ minimum_age:Number(data.minimum_age),maximum_age:Number(data.maximum_age),
          minimum_result:Number(data.minimum_result),requires_pass:data.requires_pass==='on' }),
        category:()=>({ codes:data.codes.split(',').map(code => code.trim()).filter(Boolean) }),
        reservation:()=>({ shares:dataLines(data.shares).map(([code,percent]) => ({ code,percent })) }),
        fee:()=>({ currency:'INR',lines:dataLines(data.lines).map(([label,rupees]) => ({ label,amount_paise:Math.round(rupees*100) })) })
      };
      await api('/settings/rules',{ method:'POST',data:{ kind,effective_on,source,programme_id:programme_id ?? null,
        terms:settings[kind] ? settings[kind]() : { months:Number(data.months) } } });
      await refresh('rules',null);
      notice('Rule version saved. Send the source reference to a registrar for approval.');
    });
    return el('div',{ class:'split' },list,panel('Propose a new version',form));
  }

  async function reports() {
    const [funnel,students] = await Promise.all([api('/reports/admissions-funnel'),api('/reports/student-campuses')]);
    function exportForm(path,filename) {
      const form = el('form',{ class:'compact-form' },select('Export purpose','purpose',
        ['Admissions operations','Management review','Compliance review'].map(item => [item,item])),submitButton('Download CSV'));
      submitForm(form,async data => download(await api(path,{ method:'POST',data }),filename));
      return form;
    }
    return stacked(panel('Admissions funnel',funnel.items.length
      ? table(['Campus','Department','Intake','Stage','Applications'],funnel.items.map(row =>
        [row.campus,row.department,row.intake,state(row.status),String(row.applications)]))
      : empty('No applications in your scope.'),has('admissions.export') && exportForm('/exports/admissions-funnel','admissions-funnel.csv')),
    panel('Student campus report',el('p',{},String(students.unique_students)+' unique active students in your scope.'),
      table(['Campus','Active students'],students.campuses.map(row => [row.campus,String(row.active_students)])),
      exportForm('/exports/student-campuses','student-campuses.csv')));
  }

  async function retention() {
    const due = panel('Records past their retention deadline');
    const list = panel('Deletion requests');
    const filter = select('Record type','kind',[['rejected_application','Rejected applications'],['student','Student campus records'],
      ['fee_record','Fee records']]);
    const output = stacked();
    const kindControl = filter.querySelector('select');
    async function showDue(kind) {
      output.replaceChildren();
      await appendPages(output,'/retention/deadlines?kind='+kind,row => {
        const form = el('form',{},textArea('Reason for the deletion request','purpose',reasonField),
          textArea('Why the financial records or other evidence must be kept','retention_reason',reasonField),
          submitButton('Record request'));
        submitForm(form,async data => {
          await api('/retention/requests',{ method:'POST',data:{ ...data,kind,object_id:row.id } });
          const content = await retention();
          due.closest('.retention-screen')?.replaceWith(content);
          notice('Deletion request recorded.');
        });
        return el('article',{ class:'entry' },el('h3',{},row.reference),
          el('p',{},[row.campus,'Deadline '+row.deadline,row.demo_only ? 'Synthetic approval' : row.approval_reference].join(' · ')),
          row.request_id ? empty('Deletion request on file.') : has('retention.manage') ? details('Record a deletion request',form) : null);
      });
    }
    kindControl.addEventListener('change',async () => {
      try { await showDue(kindControl.value); } catch (error) { notice(error.message,true); }
    });
    due.append(filter,output);
    await Promise.all([showDue(kindControl.value),appendPages(list,'/retention/requests',row => {
      const form = el('form',{},checkbox('I confirm that this request should remove or anonymize personal data','confirm',true),
        submitButton('Apply retention'));
      submitForm(form,async () => {
        const result = await api('/retention/requests/'+row.id+'/execute',{ method:'POST',data:{},version:row.version });
        await refresh('retention',null);
        notice(result.status==='completed' ? 'Personal data removed. Required evidence retained.' : 'Personal data removed. Private file deletion is processing.');
      });
      return el('article',{ class:'entry' },el('div',{ class:'entry-heading' },el('h3',{},row.campus+' · '+ruleNames[row.kind]),state(row.status)),
        el('p',{},row.purpose),el('p',{},row.retention_reason),
        details('Records kept',el('ul',{},row.retained.map(item => el('li',{},item)))),
        row.status==='requested' && has('retention.manage') ? details('Review and apply retention',form) : null,
        row.status==='storage_failed' ? empty('Open Jobs and alerts to retry failed private file deletion.') : null);
    })]);
    return el('div',{ class:'stack retention-screen' },due,list);
  }

  return { publicStart,masters,rules,reports,retention,enquiries,
    applications:id => id ? applicationDetail(id,false) : applicationList(false),
    'my-applications':id => id ? applicationDetail(id,true) : applicationList(true) };
}
