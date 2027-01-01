import { money, rupeesToPaise } from './fee-ledger.js';

const kindNames = { refund:'Refund',waiver:'Waiver',reversal:'Reversal' };
const statusNames = { pending:'Awaiting decision',approved:'Approved · awaiting settlement',executed:'Recorded',rejected:'Rejected',withdrawn:'Withdrawn' };

export function financeUI(ui) {
  const { element:el,api,notice,field,select,submitForm,submitButton,panel,empty,action,state,appendPages,
    navigate,versionOptions,has,currentUser,date } = ui;
  const confirmed = label => el('label',{ class:'choice' },el('input',{ type:'checkbox',required:'' }),label);
  const note = (label,name='reason') => field(label,name,{ minlength:5,maxlength:500,required:'' });
  const linkTo = (label,tab,record) => action(label,() => navigate(tab,record,true));

  async function requestForm(plan,options,after) {
    const { items } = await api('/fee-plans/'+plan.id+'/adjustment-approvers');
    if (!items.length) return empty('No finance head is assigned to this ledger.');
    const kind = options.payment_id ? 'refund' : 'waiver';
    const open = plan.instalments.filter(row => row.balance_paise>0);
    if (kind==='waiver' && (!plan.collectible_at || plan.closed_at || plan.legacy_receipts || !open.length)) {
      return empty('There are no collectible instalments available to waive.');
    }
    const form = el('form',{ class:'finance-form' },
      kind==='waiver' ? select('Instalment','instalment_number',open.map(row =>
        [row.number,'Instalment '+row.number+' · '+money(row.balance_paise)+' open'])) : null,
      field('Amount (₹)','amount',{ required:'',inputmode:'decimal',pattern:'[0-9]+(\\.[0-9]{1,2})?',maxlength:12 }),
      select('Finance head','approver_id',items.map(row => [row.id,row.name])),
      note('Reason for the '+kind),
      confirmed('I verified this request against the ledger.'),
      submitButton('Send '+kind+' request'));
    submitForm(form,async (fields,current) => {
      const data = { kind,amount_paise:rupeesToPaise(fields.amount),approver_id:fields.approver_id,reason:fields.reason,confirm:true,
        ...(kind==='refund' ? { payment_id:options.payment_id } : { instalment_number:Number(fields.instalment_number) }) };
      await api('/fee-plans/'+plan.id+'/adjustments',{ method:'POST',data,...versionOptions(current,data) });
      await after();
      notice(kindNames[kind]+' request sent for approval.');
    });
    return form;
  }

  function adjustmentControl(plan,options={}) {
    const kind = options.payment_id ? 'Refund' : 'Waiver';
    const body = el('div',{ class:'stack' });
    const details = el('details',{},el('summary',{},'Request '+kind.toLowerCase()),body);
    details.addEventListener('toggle',async () => {
      if (!details.open || body.childElementCount) return;
      body.replaceChildren(empty('Loading approvers…'));
      try {
        body.replaceChildren(await requestForm(plan,options,() => navigate('finance-approvals',{ planId:plan.id },true)));
      } catch (error) {
        body.replaceChildren(empty(error.message),action('Retry',async () => {
          body.replaceChildren(await requestForm(plan,options,() => navigate('finance-approvals',{ planId:plan.id },true)));
        }));
      }
    });
    return details;
  }

  function decisionForm(row,after) {
    const form = el('form',{ class:'finance-form' },
      select('Decision','decision',[['approve','Approve'],['reject','Reject']]),
      field('Decision reason (required for rejection)','reason',{ minlength:5,maxlength:500 }),
      confirmed('I reviewed the amount and the original ledger.'),
      submitButton('Save decision'));
    form.elements.decision.addEventListener('change',() => { form.elements.reason.required=form.elements.decision.value==='reject'; });
    submitForm(form,async ({ decision,reason:description },current) => {
      const data = { decision,...(description.trim() && { reason:description.trim() }) };
      const result = await api('/approvals/'+row.id+'/decision',{ method:'POST',data,...versionOptions(current,data,row.version) });
      await after();
      notice(result.refund_job ? 'Refund approved and queued for the original payment route.'
        : result.status==='approved' ? 'Refund approved. Record settlement after the money has been returned.'
        : decision==='approve' ? 'Decision recorded and ledger updated.' : 'Request rejected.');
    });
    return form;
  }

  function settlementForm(row,after) {
    const form = el('form',{ class:'finance-form' },
      empty('Return the approved amount through the original payment route when available. Enter the accounting or bank reference after the transfer clears.'),
      select('Payment route','route',[['original','Original payment route'],['alternate','Alternate route reviewed by Finance']]),
      field('Review reason','reason',{ minlength:5,maxlength:500,required:row.refund_job ? '' : null }),
      field('Settlement reference','reference',{ required:'',minlength:3,maxlength:80,autocomplete:'off' }),
      confirmed('I verified that '+money(row.amount_paise)+' has been returned.'),submitButton('Record settled refund'));
    form.elements.route.addEventListener('change',() => {
      form.elements.reason.required = Boolean(row.refund_job) || form.elements.route.value==='alternate';
    });
    submitForm(form,async ({ reference,route,reason },current) => {
      const data = { reference,route,confirm:true,...(reason.trim() && { reason:reason.trim() }) };
      await api('/payment-adjustments/'+row.id+'/settlement',{ method:'POST',data,...versionOptions(current,data,row.version) });
      await after();
      notice('Refund settlement recorded in the ledger.');
    });
    return form;
  }

  async function approvals(location) {
    const planId = location?.planId;
    const path = '/payment-adjustments'+(planId ? '?plan_id='+planId : '');
    const list = el('div',{ class:'finance-activity' });
    const reversals = el('div',{ class:'finance-activity' });
    const reload = () => navigate('finance-approvals',location,true);
    const render = row => el('article',{ class:'finance-activity-row' },
      el('div',{ class:'entry-heading' },el('h3',{},kindNames[row.kind]+' · '+money(row.amount_paise)),state(statusNames[row.status])),
      empty([row.full_name,row.application_no,row.receipt_no,row.instalment_number && 'Instalment '+row.instalment_number].filter(Boolean).join(' · ')),
      el('p',{},row.request_reason),
      empty(row.requester_name+' requested '+date(row.created_at)+' · Finance head '+row.approver_name),
      row.decision_reason && el('p',{},row.decision_reason),
      row.refund_job && empty('Sandbox provider · '+row.refund_job.status+' · '+row.refund_job.attempts+' attempts'),
      row.refund_job?.status==='failed' && empty('Review the provider outcome before recording settlement.'),
      row.settlement_reference && empty('Settled '+date(row.executed_at)+' · '+row.settlement_reference),
      el('div',{ class:'controls' },row.plan_id && linkTo('Open ledger','fee-ledger',row.plan_id),
        row.bank_payment_id && linkTo('Review bank payment','bank-reconciliation',{ type:'payment',id:row.bank_payment_id }),
        row.receipt_id && linkTo('View receipt','fee-ledger',{ receiptId:row.receipt_id,planId:row.plan_id })),
      row.can_decide ? decisionForm(row,reload) : null,
      row.can_settle ? settlementForm(row,reload) : null);
    await Promise.all([appendPages(list,path,render),
      appendPages(reversals,'/payment-adjustments/reversals'+(planId ? '?plan_id='+planId : ''),render)]);
    const listPanel = panel('Refunds and waivers',planId ? linkTo('Show all requests','finance-approvals') : null,list);
    const link = has('accounts.approve') ? linkTo('Open approvals inbox','approvals') : linkTo('Open fee ledger','fee-ledger');
    const { items:recovery } = await api('/payment-gateway/review');
    const gateway = recovery.length ? panel('Gateway recovery',recovery.map(row =>
      el('article',{ class:'finance-activity-row' },
        el('div',{ class:'entry-heading' },el('h3',{},money(row.amount_paise)),state(row.status==='retry' ? 'Retry scheduled' : 'Needs review')),
        empty(row.reference+' · '+row.attempts+' attempts'),
        empty(row.recovery || 'The worker is checking the original order with the provider.'),
        el('div',{ class:'controls' },linkTo('Open ledger','fee-ledger',row.plan_id),linkTo('Jobs and alerts','jobs'))))) : null;
    return el('div',{ class:'stack' },el('div',{ class:'controls' },link),listPanel,gateway,panel('Reversals',reversals));
  }

  function scopeOptions(structure,includeAll) {
    const campuses = new Map(structure.departments.map(row => [row.campus_id,row.campus]));
    return [
      ...(includeAll ? [['','All authorized locations']] : []),
      ...[...campuses].map(([id,name]) => [id,name+' · All departments']),
      ...structure.departments.map(row => [row.campus_id+'/'+row.id,row.campus+' · '+row.name])
    ];
  }

  async function collection() {
    const structure = await api('/structure');
    const filter = el('form',{ class:'finance-form finance-inline' },
      select('Location','location',scopeOptions(structure,true)),submitButton('Apply'));
    filter.elements.location.required = false;
    const totals = el('dl',{ class:'collection-totals','aria-live':'polite' });
    const planning = el('div',{ class:'stack' });
    const currency = amount => money(Number(amount));
    function forecastPanel(forecast) {
      const month = value => new Intl.DateTimeFormat('en-IN',{ month:'short',year:'numeric',timeZone:'UTC' })
        .format(new Date(value+'-01T00:00:00Z'));
      return panel('Late collections forecast',
        empty((forecast.source==='synthetic_example' ? 'Synthetic planning example' : 'Posted fee allocations')+
          ' · '+month(forecast.from)+' to '+month(forecast.to)),
        el('dl',{ class:'collection-totals' },[
          [month(forecast.period),currency(forecast.forecast_paise)],
          ['Forecast mean absolute error',currency(forecast.mae_paise)],
          ['Baseline mean absolute error',currency(forecast.baseline_mae_paise)]
        ].map(([label,value]) => el('div',{},el('dt',{},label),el('dd',{},value)))),
        el('details',{},el('summary',{},'Check the four held-out periods'),
          el('div',{ class:'finance-activity' },forecast.holdout.map(item =>
            el('div',{ class:'finance-activity-row' },el('strong',{},month(item.period)),
              empty('Observed '+currency(item.actual_paise)+' · Forecast '+currency(item.forecast_paise)+
                ' · Last-month baseline '+currency(item.baseline_paise)))))));
    }
    function agePanel(ages) {
      const labels = ['0–7 days','8–30 days','31+ days'];
      const max = Math.max(1,...ages.map(row => Number(row.amount_paise)));
      return panel('Unmatched credits by age',el('ul',{ class:'finance-age' },ages.map(row =>
        el('li',{},el('span',{},labels[row.band-1]),el('meter',{ min:0,max,value:row.amount_paise,
          'aria-label':labels[row.band-1]+' unmatched credit amount' }),
          el('strong',{},currency(row.amount_paise)),el('small',{ class:'muted' },row.payments+' credits')))));
    }
    async function load(location='') {
      const [campus_id,department_id] = location.split('/');
      const params = new URLSearchParams();
      if (campus_id) params.set('campus_id',campus_id);
      if (department_id) params.set('department_id',department_id);
      const [row,analytics] = await Promise.all([api('/reports/collection?'+params),
        has('accounts.read') ? api('/reports/finance-planning?'+params) : null]);
      if (analytics) planning.replaceChildren(agePanel(analytics.ages),forecastPanel(analytics.forecast));
      totals.replaceChildren(...[
        ['Outstanding fees',money(row.due_paise)],['Net received',money(row.received_paise)],
        ['Unmatched bank credits',money(row.unmatched_paise),row.unmatched_count+' in review']
      ].map(([label,value,detail]) => el('div',{},el('dt',{},label),el('dd',{},value),detail && el('small',{ class:'muted' },detail))));
    }
    submitForm(filter,({ location }) => load(location));
    await load();
    return el('div',{ class:'stack' },panel('Collection totals',filter,totals,
      has('reports.collection.history') ? linkTo('Open permitted audit history','audit') : null),planning);
  }

  async function journals() {
    const [structure,first] = await Promise.all([api('/structure'),api('/accounting-journals')]);
    const user = currentUser();
    const today = new Intl.DateTimeFormat('sv-SE',{ timeZone:user.organization.timezone,year:'numeric',month:'2-digit',day:'2-digit' }).format();
    const locations = scopeOptions(structure,false).filter(([id]) => {
      const [campus,department] = id.split('/');
      return user.grants.some(grant => ['accounts','finance_head'].includes(grant.role)
        && (!grant.campus_id || grant.campus_id===campus) && (!grant.department_id || grant.department_id===department));
    });
    const last = first.items[0];
    const history = el('div',{ class:'finance-activity' });
    const form = el('form',{ class:'finance-form' },
      select('Location','location',locations),el('div',{ class:'finance-inline' },
        field('From','from',{ type:'date',max:today,value:today,required:'' }),
        field('Through','to',{ type:'date',max:today,value:today,required:'' })),
      confirmed('Create a numbered journal for the manual accounting handoff.'),submitButton('Create journal CSV'));
    submitForm(form,async ({ location,from,to },current) => {
      const [campus_id,department_id] = location.split('/');
      const data = { campus_id,...(department_id && { department_id }),from,to,confirm:true };
      const result = await api('/accounting-journals',{ method:'POST',data,...versionOptions(current,data) });
      await navigate('accounting-journals',null,true);
      notice(result.journal_number+' is ready to download.');
    });
    function render(row) {
      const name = row.department_id ? structure.departments.find(item => item.id===row.department_id)?.name
        : structure.departments.find(item => item.campus_id===row.campus_id)?.campus;
      return el('article',{ class:'finance-activity-row' },
        el('div',{ class:'entry-heading' },el('h3',{},row.journal_number),
          el('a',{ class:'button',href:'/api/v1/accounting-journals/'+row.id+'/csv',download:row.journal_number+'.csv' },'Download CSV')),
        empty([name,row.from_date+' to '+row.to_date,date(row.exported_at)].filter(Boolean).join(' · ')));
    }
    history.append(...first.items.map(render));
    if (!first.items.length) history.append(empty('No journals have been exported for your locations.'));
    if (first.next_cursor) {
      const more = action('Load earlier journals',async () => {
        await appendPages(history,'/accounting-journals',render,first.next_cursor);
        more.remove();
      });
      history.append(more);
    }
    return el('div',{ class:'stack' },panel('Create journal',
      last ? empty('Last export '+date(last.exported_at)+' · '+last.journal_number) : null,
      locations.length ? form : empty('No accounting locations are available in your scope.')),
    panel('Saved journals',history));
  }

  async function legacyImports() {
    const { items:intakes } = await api('/legacy-imports/intakes');
    const progress = el('div',{ class:'finance-activity','aria-live':'polite' });
    const reopen = () => navigate('legacy-imports',null,true);
    function rosterDetails(row) {
      const list = el('ul',{ class:'finance-activity' });
      const details = el('details',{},el('summary',{},'View imported roster'),list);
      details.addEventListener('toggle',async () => {
        if (!details.open || list.childElementCount) return;
        list.append(el('li',{},'Loading roster…'));
        try {
          list.replaceChildren();
          await appendPages(list,'/legacy-imports/'+row.id+'/roster',student =>
            el('li',{ class:'finance-activity-row' },el('strong',{},student.full_name ?? student.student_no),
              empty([student.student_no,student.section,money(student.opening_paise),'Source row '+student.source_row].join(' · '))));
        } catch (error) {
          list.replaceChildren(el('li',{},error.message,action('Try again',() => {
            list.replaceChildren();
            details.open = false;
            requestAnimationFrame(() => { details.open = true; });
          })));
        }
      });
      return details;
    }
    function show(row) {
      const status = row.status==='queued' ? (row.job_status==='failed' ? 'Needs review' : 'Queued for import')
        : row.status==='invalid' ? 'Needs correction' : 'Imported';
      return el('article',{ class:'finance-activity-row' },
        el('div',{ class:'entry-heading' },el('h3',{},row.intake+' · '+row.campus),state(status)),
        empty('As of '+row.as_of+' · '+(row.actual_rows ?? 0)+' / '+row.expected_rows+' students · '+
          money(row.actual_balance_paise)+' / '+money(row.expected_balance_paise)),
        row.imported_at && empty('Imported '+date(row.imported_at)),
        row.errors.length>0 && el('ul',{},row.errors.map(error =>
          el('li',{},(error.row ? 'Row '+error.row+' · ' : '')+error.message))),
        row.sections?.length>0 && el('ul',{},row.sections.map(section =>
          el('li',{},section.section+' · '+section.students+' students · '+money(section.opening_paise)))),
        row.sections?.length>0 && rosterDetails(row),
        el('div',{ class:'controls' },row.job_status==='failed' && linkTo('View jobs and alerts','jobs'),
          action(row.status==='queued' ? 'Check progress' : 'Reconcile by section',async () => {
            const detail = await api('/legacy-imports/'+row.id);
            const article = [...progress.children].find(child => child.dataset.importId===row.id);
            const replacement = show(detail);
            replacement.dataset.importId = row.id;
            article?.replaceWith(replacement);
            replacement.querySelector('button')?.focus();
          })));
    }
    const entry = row => {
      const node = show(row);
      node.dataset.importId = row.id;
      return node;
    };
    await appendPages(progress,'/legacy-imports',entry);
    if (!intakes.length) return panel('Legacy imports',empty('No authorized intakes are available for import.'),progress);
    const form = el('form',{ class:'finance-form' },select('Intake','intake',intakes.map(row =>
      [row.id,[row.campus,row.programme,row.name].join(' · ')])),
      field('Roster file','file',{ type:'file',accept:'.csv,.xlsx',required:'' }),
      el('div',{ class:'finance-inline' },field('Balance as of','as_of',{ type:'date',required:'' }),
        field('Source roster count','rows',{ type:'number',min:1,max:2000,required:'' })),
      field('Source balance total (₹)','balance',{ inputmode:'decimal',pattern:'[0-9]{1,14}(\\.[0-9]{1,2})?',required:'' }),
      submitButton('Validate and import'));
    submitForm(form,async ({ intake,file,as_of,rows,balance }) => {
      if (!file.size || file.size>2*1024*1024) throw new Error('Choose a roster file up to 2 MB.');
      const format = /\.xlsx$/i.test(file.name) ? 'xlsx' : /\.csv$/i.test(file.name) ? 'csv' : null;
      if (!format) throw new Error('Choose a CSV or XLSX roster.');
      const params = new URLSearchParams({ intake_id:intake,format,as_of,rows,balance });
      const result = await api('/legacy-imports?'+params,{ method:'POST',bytes:file });
      const previous = [...progress.children].find(child => child.dataset.importId===result.id);
      if (previous) previous.replaceWith(entry(result));
      else progress.prepend(entry(result));
      notice(result.status==='invalid' ? 'Review the row and total errors in import history.' : 'Import saved. Check its progress below.');
    });
    return el('div',{ class:'stack' },panel('Import a roster and opening balances',
      el('a',{ href:'/legacy-roster-template.csv',download:'' },'Download CSV template'),
      empty('Select the destination intake and enter the totals from your source register. Import one sheet at a time.'),form),
    panel('Import history',action('Refresh imports',reopen),progress));
  }

  return { approvals,collection,journals,legacyImports,adjustmentControl,decisionForm };
}
