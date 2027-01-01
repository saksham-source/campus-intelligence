import { paymentCorrectionUI } from './fee-reversal.js';
import { money, rupeesToPaise } from './fee-ledger.js';

const csvHeader = 'value_date,reference,payer,narration,credit,debit';
const localTime = new Intl.DateTimeFormat('en-IN',{ dateStyle:'medium',timeStyle:'short' });
const time = value => localTime.format(new Date(value));
const positiveMoney = { inputmode:'decimal',required:'',pattern:'[0-9]+(\\.[0-9]{1,2})?',maxlength:12 };
const stateLabels = [
  ['in_queue','Needs review'],['waiting_for_guardian','Waiting for guardian'],
  ['receipted','Receipted'],['not_a_fee','Non-fee income'],['reversed','Reversed']
];
const stateLabel = value => stateLabels.find(([key]) => key===value)?.[1] ?? value.replaceAll('_',' ');

export function bankUI(ui) {
  const { element:el,api,action,notice,field,select,submitButton,submitForm,panel,empty,state,
    appendPages,navigate,versionOptions,has } = ui;
  const correction = paymentCorrectionUI(ui);
  const open = (type,id) => navigate('bank-reconciliation',type ? { type,id } : null,true);
  const verification = (name='verification_note') => field('Verification note',name,{ required:'',minlength:5,maxlength:300 });
  const status = value => state(stateLabel(value));
  const bankAmount = value => money(Number(value));
  const controls = (...children) => el('div',{ class:'controls' },children);
  const fact = (label,value) => el('div',{},el('dt',{},label),el('dd',{},String(value)));
  const facts = (...children) => el('dl',{ class:'bank-facts' },children);
  const buttonTo = (label,type,id) => action(label,() => open(type,id));
  const mainLink = () => controls(buttonTo('Back to bank reconciliation'));

  function download(name,content) {
    const url = URL.createObjectURL(new Blob([content],{ type:'text/csv;charset=utf-8' }));
    el('a',{ href:url,download:name }).click();
    setTimeout(() => URL.revokeObjectURL(url),1500);
  }

  function importForm(accounts) {
    const form = el('form',{ class:'bank-upload' },
      select('Bank account','account',accounts.map(row => [row.id,row.campus+' · '+row.name])),
      field('Opening balance in rupees','opening',{ inputmode:'decimal',required:'',maxlength:18,pattern:'-?[0-9]+(\\.[0-9]{1,2})?' }),
      field('Closing balance in rupees','closing',{ inputmode:'decimal',required:'',maxlength:18,pattern:'-?[0-9]+(\\.[0-9]{1,2})?' }),
      field('Statement CSV','statement',{ type:'file',accept:'.csv,text/csv',required:'' }),
      el('label',{ class:'choice' },el('input',{ type:'checkbox',name:'background' }),'Run in background'),
      submitButton('Validate and import'));
    const help = el('p',{ class:'muted' },'UTF-8 CSV, up to 10 MB. Use yyyy-mm-dd dates and enter the original statement balances.');
    submitForm(form,async ({ account,opening,closing,statement,background },current) => {
      if (!statement.size || statement.size>10*1024*1024 || !/\.csv$/i.test(statement.name)) {
        throw new Error('Choose a nonempty CSV file up to 10 MB.');
      }
      const query = new URLSearchParams({ account_id:account,opening,closing });
      if (background) query.set('background','true');
      const keyData = [query.toString(),statement.name,statement.size,statement.lastModified];
      try {
        const report = await api('/bank-statements?'+query,{ method:'POST',
          bytes:statement.slice(0,statement.size,'text/csv'),...versionOptions(current,keyData) });
        await open('import',report.id);
        notice(report.status==='completed' ? 'Statement imported.' : 'Statement validated and queued.');
      } catch (error) {
        if (error.code==='BAD_ROW' && error.fields?.rows?.length) error.message += ' Rows '+error.fields.rows.join(', ')+'.';
        if (error.code==='TOTAL_MISMATCH') error.message += ' Difference '+bankAmount(error.fields.difference_paise)+'.';
        throw error;
      }
    });
    return panel('Import a statement',help,form,controls(
      action('Download CSV template',() => download('bank-statement-template.csv',csvHeader+'\n')),
      action('Download invented example',() => download('invented-bank-statement.csv',[
        csvHeader,'2026-12-10,DEMO-AMBIG-4101,RIYA VERMA,UPI COLLEGE FEE,28600,',
        '2026-12-10,DEMO-AUTO-4102,Arjun Rao,APP-DEMO-BANK-ARJUN,31000,',''
      ].join('\n')))),empty('For the invented example, use ₹0 opening and ₹59,600 closing.'));
  }

  function importEntry(row) {
    return el('article',{ class:'bank-list-row' },
      el('div',{},el('h3',{},row.account_name),el('p',{ class:'muted' },time(row.submitted_at))),
      el('div',{},status(row.status),row.completed_at
        ? el('p',{ class:'muted' },row.new_count+' new · '+row.duplicate_count+' already known') : null),
      buttonTo('Open import','import',row.id));
  }

  function bankRow(row) {
    return el('article',{ class:'bank-list-row' },
      el('div',{},el('h3',{},bankAmount(row.amount_paise)),el('p',{ class:'muted' },row.value_date+' · '+row.account_name)),
      status(row.state),buttonTo('Review payment','payment',row.id));
  }

  async function home() {
    const { items } = await api('/bank-accounts');
    const applicable = items.filter(row => row.can_import);
    const listing = el('div',{ class:'bank-list' });
    const payments = el('div',{ class:'bank-list' });
    const filter = el('form',{ class:'bank-filter' },
      select('Bank account','account_id',[['','All bank accounts'],...items.map(row => [row.id,row.campus+' · '+row.name])]),
      select('Payment status','state',stateLabels),submitButton('Apply filters'));
    filter.elements.account_id.required = false;
    await Promise.all([
      appendPages(listing,'/bank-statements',importEntry),
      appendPages(payments,'/payments',bankRow)
    ]);
    submitForm(filter,async ({ account_id,state }) => {
      const query = new URLSearchParams({ state });
      if (account_id) query.set('account_id',account_id);
      const next = el('div');
      await appendPages(next,'/payments?'+query,bankRow);
      payments.replaceChildren(...next.childNodes);
    });
    if (!items.length) return panel('Bank accounts',empty('There are no bank accounts available in your scope.'));
    const last = items.map(row => row.last_import_at).filter(Boolean).sort().at(-1);
    return el('div',{ class:'stack bank-workspace' },
      panel('Payment review',filter,payments),
      el('div',{ class:'bank-layout' },panel('Recent imports',empty(last ? 'Last completed import '+time(last)+'.' : 'No statements have been imported.'),listing),
        applicable.length ? importForm(applicable) : null));
  }

  function importLine(row) {
    return el('article',{ class:'bank-list-row' },
      el('div',{},el('h3',{},'Row '+row.row_number),el('p',{ class:'muted' },time(row.recorded_at))),
      status(row.duplicate ? 'duplicate' : 'new'),buttonTo('Open line','line',row.id));
  }

  async function report(id) {
    const row = await api('/bank-statements/'+id);
    const lines = el('div',{ class:'bank-list' });
    if (row.completed_at) await appendPages(lines,'/bank-statements/'+id+'/lines',importLine);
    const retry = row.status==='failed' && row.job_id && has('bank_statements.import')
      && !['BANK_SCOPE_CHANGED','FILE_UNAVAILABLE','FILE_REJECTED','ADAPTER_UNCONFIGURED'].includes(row.last_error);
    const progress = el('span',{ role:'status' },status(row.status));
    const view = el('div',{ class:'stack bank-workspace' },mainLink(),
      panel(row.account_name,controls(progress,
        !row.completed_at && buttonTo('Refresh progress','import',id),
        retry && action('Retry import',async () => {
          await api('/jobs/'+row.job_id+'/retry',{ method:'POST',data:{} });
          await open('import',id);
        })),
      facts(fact('Submitted',time(row.submitted_at)),fact('Validated rows',row.row_count),fact('Incoming credits',row.credit_count),
        fact('Opening balance',bankAmount(row.opening_paise)),fact('Closing balance',bankAmount(row.closing_paise)),
        fact('Total credits',bankAmount(row.credit_paise)),fact('Total debits',bankAmount(row.debit_paise))),
      row.completed_at ? facts(fact('New',row.new_count),fact('Already known',row.duplicate_count),
        fact('Automatically matched',row.matched_count),fact('Queued for Accounts',row.queued_count))
        : empty(row.status==='failed'
          ? (row.last_error==='BANK_SCOPE_CHANGED' ? 'The upload grant or bank account changed. A currently authorized officer can upload the original file.'
            : 'The import could not complete. Review the job or retry the original statement.')
          : 'The file passed validation and scanning. Credits and allocations will appear together after processing.')),
      row.completed_at && panel('Incoming credit lines',lines));
    if (['queued','running','retry'].includes(row.status)) {
      const poll = async () => {
        if (!view.isConnected) return;
        try {
          const latest = await api('/bank-statements/'+id);
          if (!view.isConnected) return;
          if (['completed','failed'].includes(latest.status)) {
            view.replaceWith(await report(id));
            return;
          }
          if (progress.textContent!==stateLabel(latest.status)) progress.replaceChildren(status(latest.status));
        } catch {
          if (view.isConnected) progress.textContent = 'Progress temporarily unavailable';
        }
        setTimeout(poll,3000);
      };
      setTimeout(poll,1500);
    }
    return view;
  }

  async function line(id) {
    const row = await api('/bank-import-lines/'+id);
    return el('div',{ class:'stack' },mainLink(),panel('Statement row '+row.row_number,
      facts(fact('Recorded',time(row.recorded_at)),fact('Import result',row.duplicate ? 'Already known' : 'New credit'),
        fact('Bank reference',row.reference),fact('Narration',row.narration)),
      controls(buttonTo('Open statement','import',row.import_id),buttonTo('Open original payment','payment',row.payment_id))));
  }

  function candidateLabel(candidate) {
    return (candidate.full_name || candidate.application_no)+' · '+candidate.application_no+' · Instalment '+candidate.instalment_number;
  }

  function candidateEntry(row,choose) {
    const evidence = row.reasons;
    return el('article',{ class:'bank-candidate' },
      el('div',{},el('h3',{},row.full_name || row.application_no),
        el('p',{ class:'muted' },row.application_no+' · Instalment '+row.instalment_number+' · '+bankAmount(row.open_paise)+' open')),
      el('p',{ class:'bank-score' },el('strong',{},String(row.score)),el('span',{},' / 100')),
      el('p',{ class:'muted bank-score-reasons' },[
        evidence.amount+' amount',evidence.reference+' reference',evidence.name+' name',evidence.date+' date',
        evidence.gateway_exact ? 'Sandbox reference verified' : null
      ].filter(Boolean).join(' · ')),choose ? action('Choose instalment',() => choose(row)) : null);
  }

  async function candidateReview(payment, afterDecision) {
    const chosen = [];
    const working = el('div',{ class:'stack' });
    const results = el('div',{ class:'bank-list','aria-live':'polite' });
    const lookup = el('form',{ class:'bank-filter' },
      field('Find a name, application or student number','q',{ type:'search',maxlength:120 }),submitButton('Search'));
    const allocate = el('form',{ class:'stack' },working,verification(),
      el('label',{ class:'choice' },el('input',{ type:'checkbox',required:'' }),
        'I checked the source and approve these allocations.'),
      submitButton('Confirm and issue receipt'));
    allocate.hidden = true;
    const applied = el('p',{ class:'muted','aria-live':'polite' });
    const picked = el('div',{ class:'stack' });

    function updateRemaining() {
      const amounts = [...working.querySelectorAll('input')].map(input => rupeesToPaise(input.value));
      const left = payment.amount_paise-amounts.reduce((total,amount) => total+amount,0);
      const owners = new Set(chosen.map(row => row.plan_id)).size;
      applied.textContent = left < 0 ? bankAmount(-left)+' over the payment total'
        : left===0 ? 'Payment fully allocated'
          : bankAmount(left)+(owners===1 ? ' will be credited to this ledger' : ' will stay on the payment pending beneficiary verification');
      for (const [index,input] of [...working.querySelectorAll('input')].entries()) {
        const excess = Math.max(0,amounts[index]-chosen[index].open_paise);
        input.closest('.bank-allocation-line').querySelector('.bank-excess').textContent = excess ? bankAmount(excess)+' above the outstanding instalment balance.' : '';
      }
    }

    function render() {
      allocate.hidden = !chosen.length;
      working.replaceChildren(...chosen.map((row,index) => el('div',{ class:'bank-allocation-line' },
        el('strong',{},candidateLabel(row)),
        field('Amount in rupees','split_'+index,{ ...positiveMoney,value:row.tender }),
        el('small',{ class:'muted bank-excess' }),
        action('Remove',() => {
          saveDraft();
          chosen.splice(index,1);
          render();
        }))),applied);
      updateRemaining();
    }

    function saveDraft() {
      for (const [index,row] of chosen.entries()) row.tender = working.querySelector('[name=split_'+index+']').value;
    }

    function choose(row) {
      if (chosen.some(item => item.plan_id===row.plan_id && item.instalment_number===row.instalment_number)) {
        notice('This instalment is already selected. Edit its amount below.',true);
        return;
      }
      saveDraft();
      const remaining = payment.amount_paise-chosen.reduce((total,item) => total+rupeesToPaise(item.tender),0);
      chosen.push({ ...row,tender:remaining>0 ? String(Math.min(remaining,row.open_paise)/100) : '' });
      render();
      working.querySelector('[name=split_'+(chosen.length-1)+']').focus();
    }

    if (payment.can_allocate && payment.state==='in_queue') {
      allocate.addEventListener('input',updateRemaining);
      submitForm(allocate,async ({ verification_note },form) => {
        saveDraft();
        const allocations = chosen.map(row => ({
          plan_id:row.plan_id,plan_version:row.plan_version,instalment_number:row.instalment_number,amount_paise:rupeesToPaise(row.tender)
        }));
        const data = { allocations,verification_note,confirm:true };
        await api('/payments/'+payment.id+'/allocations',{ method:'POST',data,...versionOptions(form,data,payment.version) });
        await afterDecision('Payment allocated and receipt issued.');
      });
      picked.append(allocate);
    }
    const guardianTarget = select('Follow up about','plan_id',[['','Choose a candidate first']]);
    const guardianChoices = guardianTarget.querySelector('select');
    const followup = payment.can_follow_up && payment.state==='in_queue' ? panel('Guardian follow-up',
      empty('Call only a contact authorized on the application. Verify the contact’s identity before sharing student information.')) : null;
    if (followup) {
      guardianChoices.required = true;
      const form = el('form',{},guardianTarget,field('Follow-up due','due_at',{ type:'datetime-local',required:'' }),
        verification(),submitButton('Ask guardian'));
      submitForm(form,async ({ plan_id,due_at,verification_note }) => {
        await api('/payments/'+payment.id+'/guardian-followup',{ method:'POST',version:payment.version,
          data:{ plan_id,due_at:new Date(due_at).toISOString(),verification_note } });
        await afterDecision('Follow-up assigned to you.');
      });
      followup.append(form);
    }
    async function load(q) {
      const result = await api('/payments/'+payment.id+'/candidates'+(q ? '?q='+encodeURIComponent(q) : ''));
      const canChoose = payment.can_allocate && payment.state==='in_queue';
      results.replaceChildren(...result.items.map(row => candidateEntry(row,canChoose ? choose : null)));
      if (!result.items.length) results.append(empty('No eligible instalments found.'));
      if (followup) {
        const unique = [...new Map(result.items.map(row => [row.plan_id,row])).values()];
        guardianChoices.replaceChildren(el('option',{ value:'' },'Select a fee plan'),
          ...unique.map(row => el('option',{ value:row.plan_id },(row.full_name || row.application_no)+' · '+row.application_no)));
      }
    }
    await load();
    submitForm(lookup,({ q }) => load(q.trim()));
    return el('div',{ class:'stack' },panel('Candidate instalments',lookup,results),picked,followup);
  }

  function guardianOutcome(payment,afterDecision) {
    const followup = payment.followup;
    if (!followup) return null;
    if (!followup.assigned_to_me) return panel('Guardian follow-up',empty('Assigned to another Accounts officer. Due '+time(followup.due_at)+'.'));
    const contact = el('p',{ class:'muted','aria-live':'polite' });
    const form = el('form',{},
      select('Call outcome','outcome',[['unavailable','Contact unavailable'],['unauthorized','Contact not authorized'],
        ['mismatch','Reference mismatch'],['verified','Contact and payment verified']]),
      field('Last four digits given by the contact','last_four',{ inputmode:'numeric',maxlength:4,pattern:'[0-9]{4}',autocomplete:'off' }),
      el('label',{ class:'choice' },el('input',{ type:'checkbox',name:'contact_verified' }),
        'I verified the contact’s identity before sharing student information.'),verification(),submitButton('Record outcome'));
    submitForm(form,async ({ outcome,last_four,contact_verified,verification_note }) => {
      await api('/payments/'+payment.id+'/guardian-followup/outcome',{ method:'POST',version:payment.version,
        data:{ outcome,last_four:last_four||undefined,contact_verified:Boolean(contact_verified),verification_note } });
      await afterDecision('Outcome recorded. The payment is back in the review queue.');
    });
    return panel('Guardian follow-up',empty('Due '+time(followup.due_at)+'. Use an authorized phone contact and confirm their identity before discussing the payment.'),
      action('Check authorized contact',async () => {
        const result = await api('/payments/'+payment.id+'/guardian-followup/contact');
        contact.textContent = result.contact ? result.contact.name+' · '+result.contact.phone : 'No current authorization for this contact.';
      }),contact,form);
  }

  function otherDecision(payment,afterDecision) {
    if (payment.state==='in_queue' && payment.can_allocate) {
      const form = el('form',{},field('Reason','reason',{ required:'',minlength:5,maxlength:500 }),
        submitButton('Mark as non-fee income'));
      submitForm(form,async ({ reason }) => {
        await api('/payments/'+payment.id+'/not-a-fee',{ method:'POST',version:payment.version,data:{ reason,confirm:true } });
        await afterDecision('Payment marked as non-fee income.');
      });
      return el('details',{},el('summary',{},'Non-fee income'),form);
    }
    if (payment.pending_approval_id) return correction.pending(payment,afterDecision);
    if (payment.state==='receipted' && payment.can_request_reversal) {
      return correction.request('/payments/'+payment.id+'/reversal',payment.version,afterDecision,true);
    }
    return null;
  }

  function creditBeneficiary(payment,refresh) {
    if (!payment.unapplied_paise) return null;
    if (payment.beneficiary_plan_id) return controls(empty(bankAmount(payment.unapplied_paise)+' assigned to the verified beneficiary.'),
      action('Open credited ledger',() => navigate('fee-ledger',payment.beneficiary_plan_id,true)));
    const message = empty(bankAmount(payment.unapplied_paise)+' is awaiting a verified beneficiary.');
    if (!payment.can_allocate || payment.pending_approval_id) return message;
    const results = el('div',{ class:'stack','aria-live':'polite' });
    const find = el('form',{ class:'bank-filter' },field('Application or student number','q',{ type:'search',required:'',maxlength:120 }),
      submitButton('Find fee plan'));
    submitForm(find,async ({ q }) => {
      const { items } = await api('/fee-plans?limit=10&q='+encodeURIComponent(q.trim()));
      const plans = items.filter(plan => !plan.closed_at && ['accepted','enrolled'].includes(plan.status));
      if (!plans.length) { results.replaceChildren(empty('No open fee plans found.')); return; }
      const form = el('form',{},select('Verified beneficiary','plan_id',
        plans.map(row => [row.id,row.application_no+' · '+row.full_name])),verification(),submitButton('Assign credit'));
      submitForm(form,async ({ plan_id,verification_note },current) => {
        const data = { plan_id,verification_note,confirm:true };
        await api('/payments/'+payment.id+'/credit-beneficiary',{ method:'POST',data,...versionOptions(current,data,payment.version) });
        await refresh('Remainder credited to the verified ledger.');
      });
      results.replaceChildren(form);
    });
    return el('details',{},el('summary',{},'Verify the remaining credit'),message,find,results);
  }

  async function paymentPage(id) {
    const payment = await api('/payments/'+id);
    const afterDecision = async message => { await open('payment',id); notice(message); };
    const imports = el('div',{ class:'bank-list' });
    const canReview = has('payments.candidates') && ['in_queue','waiting_for_guardian'].includes(payment.state);
    const [review] = await Promise.all([
      canReview ? candidateReview(payment,afterDecision) : null,
      appendPages(imports,'/payments/'+id+'/import-lines',importLine)
    ]);
    const transitions = payment.events.map(row => {
      const evidence = row.evidence;
      const scores = evidence.candidates?.map(candidate =>
        candidate.score+' ('+candidate.reasons.amount+' amount, '+candidate.reasons.reference+' reference, '+
        candidate.reasons.name+' name, '+candidate.reasons.date+' date)').join(' · ');
      return el('li',{},el('strong',{},stateLabel(row.to_state)),el('p',{ class:'muted' },
        time(row.occurred_at)+' · '+(row.actor_kind==='system_rule' ? 'System rule' : row.actor_name)),
      evidence.verification_note || evidence.reason || evidence.guardian_outcome || null,
      scores ? el('p',{ class:'muted' },evidence.formula_version+' · '+scores) : null);
    });
    return el('div',{ class:'stack bank-workspace' },mainLink(),
      panel(bankAmount(payment.amount_paise),controls(status(payment.state),buttonTo('Open original import','import',payment.original_import_id)),
        facts(fact('Bank account',payment.account_name),fact('Value date',payment.value_date),
          payment.payer ? fact('Payer',payment.payer) : null,fact('Bank reference',payment.reference)),
        creditBeneficiary(payment,afterDecision),otherDecision(payment,afterDecision),
        payment.receipts.length ? el('ul',{ class:'bank-timeline' },...payment.receipts.map(row => el('li',{},
          row.receipt_no+' · '+bankAmount(row.amount_paise)+' ',row.reversed && status('reversed'),
          has('accounts.read') && controls(el('a',{ href:'/api/v1/fee-receipts/'+row.id+'/pdf',download:'' },'Download receipt PDF'),
            action('Open fee ledger',() => navigate('fee-ledger',row.plan_id,true)))))) : null),
      guardianOutcome(payment,afterDecision),review,
      el('div',{ class:'bank-layout' },panel('Decision history',el('ol',{ class:'bank-timeline' },transitions)),
        panel('Statement appearances',imports)));
  }

  const screens = { import:report,payment:paymentPage,line };
  return location => location ? screens[location.type](location.id) : home();
}
