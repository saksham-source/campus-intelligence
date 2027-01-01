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
      notice(result.status==='approved' ? 'Refund approved. Record settlement after the money has been returned.'
        : decision==='approve' ? 'Decision recorded and ledger updated.' : 'Request rejected.');
    });
    return form;
  }

  function settlementForm(row,after) {
    const form = el('form',{ class:'finance-form' },
      empty('Return the approved amount through the original payment route when available. Enter the accounting or bank reference after the transfer clears.'),
      field('Settlement reference','reference',{ required:'',minlength:3,maxlength:80,autocomplete:'off' }),
      confirmed('I verified that '+money(row.amount_paise)+' has been returned.'),submitButton('Record settled refund'));
    submitForm(form,async ({ reference },current) => {
      const data = { reference,confirm:true };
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
    return el('div',{ class:'stack' },el('div',{ class:'controls' },link),listPanel,panel('Reversals',reversals));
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
    async function load(location='') {
      const [campus_id,department_id] = location.split('/');
      const params = new URLSearchParams();
      if (campus_id) params.set('campus_id',campus_id);
      if (department_id) params.set('department_id',department_id);
      const row = await api('/reports/collection?'+params);
      totals.replaceChildren(...[
        ['Outstanding fees',money(row.due_paise)],['Net received',money(row.received_paise)],
        ['Unmatched bank credits',money(row.unmatched_paise),row.unmatched_count+' in review']
      ].map(([label,value,detail]) => el('div',{},el('dt',{},label),el('dd',{},value),detail && el('small',{ class:'muted' },detail))));
    }
    submitForm(filter,({ location }) => load(location));
    await load();
    return panel('Collection totals',filter,totals,
      has('reports.collection.history') ? linkTo('Open permitted audit history','audit') : null);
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

  return { approvals,collection,journals,adjustmentControl,decisionForm };
}
