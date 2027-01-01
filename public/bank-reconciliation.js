import { paymentCorrectionUI } from './fee-reversal.js';
import { money, rupeesToPaise } from './fee-ledger.js';
import { icon } from './workspace-visuals.js';

const csvHeader = 'value_date,reference,payer,narration,credit,debit';
const localTime = new Intl.DateTimeFormat('en-IN',{ dateStyle:'medium',timeStyle:'short' });
const time = value => localTime.format(new Date(value));
const positiveMoney = { inputmode:'decimal',required:'',pattern:'[0-9]+(\\.[0-9]{1,2})?',maxlength:12 };
const stateLabels = [
  ['in_queue','Needs review'],['waiting_for_guardian','Waiting for guardian'],
  ['receipted','Receipted'],['not_a_fee','Non-fee income'],['reversed','Reversed']
];
async function allocationKey(payment,data) {
  const intent = new TextEncoder().encode(JSON.stringify([payment.id,payment.version,data]));
  const hash = await crypto.subtle.digest('SHA-256',intent);
  return 'bank_alloc_'+Array.from(new Uint8Array(hash),byte => byte.toString(16).padStart(2,'0')).join('');
}
const stateLabel = value => stateLabels.find(([key]) => key===value)?.[1] ?? value.replaceAll('_',' ');

export function bankUI(ui) {
  const { element:el,api,action,notice,field,select,submitButton,submitForm,panel,empty,state,
    appendPages,navigate,versionOptions,has,currentUser } = ui;
  const correction = paymentCorrectionUI(ui);
  const open = (type,id) => navigate('bank-reconciliation',type ? { type,id } : null,true);
  const verification = (name='verification_note') => field('Verification note',name,{ required:'',minlength:5,maxlength:300 });
  const status = value => {
    const chip = state(stateLabel(value));
    chip.dataset.state = value;
    return chip;
  };
  const bankAmount = value => money(Number(value));
  const controls = (...children) => el('div',{ class:'controls' },children);
  const fact = (label,value) => el('div',{},el('dt',{},label),el('dd',{},String(value)));
  const facts = (...children) => el('dl',{ class:'bank-facts' },children);
  const buttonTo = (label,type,id) => action(label,() => open(type,id));
  const mainLink = () => {
    const back = buttonTo('Back to bank reconciliation');
    back.prepend(icon('arrow-left'));
    return controls(back);
  };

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

  let queueOwner, queueQuery = '', queueRows = [];
  function sessionQueue() {
    const identity = currentUser()?.id;
    if (identity!==queueOwner) {
      queueOwner = identity;
      queueQuery = '';
      queueRows = [];
    }
  }

  async function queuePanel(accounts,selected) {
    sessionQueue();
    const rows = el('ul',{ class:'bank-queue-list','aria-label':'Bank payments','aria-describedby':'bank-queue-keys' });
    const metrics = el('p',{ class:'bank-queue-total',role:'status' });
    const pageActions = controls();
    const saved = new URLSearchParams(queueQuery);
    const limits = { inputmode:'decimal',pattern:'[0-9]+(\\.[0-9]{1,2})?',maxlength:12 };
    const filter = el('form',{ class:'bank-queue-filters' },
      select('Bank account','account_id',[['','All accounts'],...accounts.map(row => [row.id,row.campus+' · '+row.name])]),
      select('Payment status','state',stateLabels),
      field('From date','from',{ type:'date' }),field('Through date','to',{ type:'date' }),
      field('Min. amount (₹)','min_amount_paise',limits),field('Max. amount (₹)','max_amount_paise',limits),
      field('Min. age (days)','min_age_days',{ type:'number',min:0,max:3650000 }),
      field('Min. import score','min_score',{ type:'number',min:0,max:100 }),
      submitButton('Apply filters'));
    filter.elements.account_id.required = false;
    for (const [key,value] of saved) filter.elements[key].value = key.endsWith('_paise') ? Number(value)/100 : value;
    const filterBox = el('details',{},el('summary',{},'Queue filters'),filter);
    filterBox.open = Boolean(queueQuery);
    const foot = el('p',{ class:'muted' });
    const listButtons = () => [...rows.querySelectorAll('button')];
    function mark(button) {
      if (!button) return;
      for (const sibling of listButtons()) sibling.tabIndex = sibling===button ? 0 : -1;
    }
    rows.addEventListener('focusin',event => { if (event.target.matches('button')) mark(event.target); });
    rows.addEventListener('keydown',event => {
      if (!event.target.matches('button') || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const buttons = listButtons();
      buttons[buttons.indexOf(event.target)+(event.key==='ArrowUp' ? -1 : 1)]?.focus();
    });
    async function load(query,cursor) {
      const params = new URLSearchParams(query);
      if (cursor) params.set('cursor',cursor);
      const page = await api('/payments?'+params);
      if (!cursor) {
        queueRows = [];
        rows.replaceChildren();
      }
      queueRows.push(...page.items);
      for (const row of page.items) {
        const button = action('',() => open('payment',row.id));
        button.classList.add('bank-queue-row');
        button.dataset.payment = row.id;
        button.tabIndex = -1;
        if (row.id===selected) button.setAttribute('aria-current','true');
        button.append(el('strong',{},bankAmount(row.amount_paise)),
          el('span',{ class:'muted' },row.value_date+' · '+row.age_days+'d'),
          el('small',{ class:'muted' },row.account_name),el('small',{ class:'bank-row-score',title:'Import score' },row.score+'/100'));
        rows.append(el('li',{},button));
      }
      const buttons = listButtons();
      if (!cursor) mark(buttons.find(button => button.dataset.payment===selected) ?? buttons[0]);
      else buttons[buttons.length-page.items.length]?.focus();
      const qualifiedAccounts = accounts.filter(row => !params.get('account_id') || row.id===params.get('account_id'));
      const last = qualifiedAccounts.map(row => row.last_import_at).filter(Boolean).sort().at(-1);
      metrics.replaceChildren(el('strong',{},bankAmount(page.total_amount_paise)),
        el('span',{},page.count+' '+(page.count===1 ? 'payment' : 'payments')));
      foot.textContent = (page.count ? '' : 'No payments match these filters. ')+
        (last ? 'Last import '+time(last)+'.' : 'No completed import yet.');
      pageActions.replaceChildren(...(page.next_cursor ? [action('Load more payments',() => load(query,page.next_cursor))] : []));
    }
    submitForm(filter,async values => {
      const query = new URLSearchParams();
      for (const [key,value] of Object.entries(values)) {
        if (value && !(key==='state' && value==='in_queue')) query.set(key,key.endsWith('_paise') ? rupeesToPaise(value) : value);
      }
      await load(query.toString());
      queueQuery = query.toString();
    });
    await load(queueQuery);
    return panel('Bank payments',metrics,filterBox,
      el('p',{ id:'bank-queue-keys',class:'muted bank-keys' },
        el('kbd',{},'↑'), ' ',el('kbd',{},'↓'),' move · ',el('kbd',{},'Enter'),' open'),
      rows,pageActions,foot);
  }

  async function home() {
    const { items } = await api('/bank-accounts');
    if (!items.length) return panel('Bank accounts',empty('There are no bank accounts available in your scope.'));
    const applicable = items.filter(row => row.can_import);
    const listing = el('div',{ class:'bank-list' });
    const [queue] = await Promise.all([
      queuePanel(items),
      appendPages(listing,'/bank-statements',importEntry)
    ]);
    const tools = el('div',{ class:'stack' },applicable.length ? importForm(applicable) : null,panel('Recent imports',listing));
    return el('div',{ class:'stack bank-workspace' },el('div',{ class:'bank-home split' },queue,tools));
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
    const scoring = !row.completed_at && row.status!=='failed'
      ? el('div',{ class:'bank-scoring' },el('label',{ for:'bank-scoring-progress' },'Scoring '+row.credit_count+' incoming credits'),
        el('progress',{ id:'bank-scoring-progress' }))
      : null;
    const view = el('div',{ class:'stack bank-workspace' },mainLink(),
      panel(row.account_name,controls(progress,
        !row.completed_at && buttonTo('Refresh progress','import',id),
        retry && action('Retry import',async () => {
          await api('/jobs/'+row.job_id+'/retry',{ method:'POST',data:{} });
          await open('import',id);
        })),
      scoring,facts(fact('Submitted',time(row.submitted_at)),fact('Validated rows',row.row_count),fact('Incoming credits',row.credit_count),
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
      ].filter(Boolean).join(' · ')),choose ? action('Review instalments',() => choose(row)) : null);
  }

  async function candidateReview(payment, afterDecision) {
    const chosen = [];
    const working = el('div',{ class:'stack' });
    const results = el('div',{ class:'bank-list','aria-live':'polite' });
    const lookup = el('form',{ class:'bank-filter' },
      field('Find a name, application or student number','q',{ type:'search',maxlength:120 }),submitButton('Search'));
    const draftNote = action('Draft note from match evidence',() => {
      const input = allocate.elements.verification_note;
      if (input.value) {
        notice('Clear the current note to generate a new draft.',true);
        input.focus();
        return;
      }
      const descriptions = chosen.map(row => {
        const reasons = row.reasons;
        if (!reasons) return row.application_no+' instalment '+row.instalment_number;
        const indicators = [reasons.amount && 'amount',reasons.reference && 'reference',
          reasons.name && 'payer name',reasons.date && 'date'].filter(Boolean);
        return row.application_no+' instalment '+row.instalment_number+
          (indicators.length ? ' has '+indicators.join(', ')+' evidence' : ' needs source verification');
      });
      input.value = ('Score review: '+descriptions.join('. ')+'.').slice(0,300);
      input.focus();
      notice('Review the draft against the bank narration and supporting evidence before saving.');
    });
    const allocate = el('form',{ class:'stack' },working,verification(),draftNote,
      el('label',{ class:'choice' },el('input',{ type:'checkbox',required:'' }),
        'I checked the source and approve these allocations.'),
      submitButton('Confirm and issue receipts'));
    allocate.hidden = true;
    const applied = el('p',{ class:'muted','aria-live':'polite' });
    const selected = el('div',{ class:'stack', 'aria-live':'polite' },empty('Select a candidate to review the fee plan.'));
    const picked = panel('Instalments',selected);
    let selection = 0;
    async function reviewPlan(row,focus=false) {
      const request = ++selection;
      selected.replaceChildren(empty('Loading instalments…'));
      try {
        const plan = await api('/fee-plans/'+row.plan_id);
        if (request!==selection) return;
        const heading = el('h3',{ tabindex:'-1' },plan.full_name || plan.application_no);
        selected.replaceChildren(heading,
          ...plan.instalments.map(demand => el('article',{ class:'bank-instalment' },
            el('h4',{},'Instalment '+demand.number),empty('Due '+demand.due_on),
            facts(fact('Demand',bankAmount(demand.amount_paise)),fact('Paid',bankAmount(demand.paid_paise)),
              fact('Open',bankAmount(demand.balance_paise))),
            payment.can_allocate && payment.state==='in_queue' && demand.balance_paise>0
              ? action('Allocate to instalment '+demand.number,() => choose({ ...row,instalment_number:demand.number,open_paise:demand.balance_paise,plan_version:plan.version }))
              : null)));
        if (focus && heading.isConnected) heading.focus();
      } catch (error) {
        if (request===selection) selected.replaceChildren(empty(error.message),action('Retry instalments',() => reviewPlan(row)));
      }
    }

    function updateRemaining() {
      const amounts = [...working.querySelectorAll('input')].map(input => rupeesToPaise(input.value));
      const left = payment.amount_paise-amounts.reduce((total,amount) => total+amount,0);
      applied.textContent = left < 0 ? bankAmount(-left)+' over the payment total' : left>0 && chosen.length ? bankAmount(left)+(new Set(chosen.map(row => row.plan_id)).size===1
        ? ' will be added as credit on the selected fee plan.' : ' will stay unapplied on this payment until a beneficiary is verified.')
        : 'The full payment is allocated.';
      for (const [index,input] of [...working.querySelectorAll('input')].entries()) {
        const excess = Math.max(0,amounts[index]-chosen[index].open_paise);
        input.closest('.bank-allocation-line').querySelector('.bank-excess').textContent = excess ? bankAmount(excess)+' exceeds this instalment’s balance.' : '';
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
        notice('This instalment is already selected.',true);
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
      submitForm(allocate,async ({ verification_note }) => {
        saveDraft();
        const allocations = chosen.map(row => ({
          plan_id:row.plan_id,instalment_number:row.instalment_number,amount_paise:rupeesToPaise(row.tender),plan_version:row.plan_version
        }));
        const data = { allocations,verification_note,confirm:true };
        const result = await api('/payments/'+payment.id+'/allocations',{
          method:'POST',data,version:payment.version,key:await allocationKey(payment,data)
        });
        await afterDecision('Payment allocated.',result);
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
      const entries = result.items.map(row => candidateEntry(row,candidate => reviewPlan(candidate,true)));
      results.replaceChildren(...entries.slice(0,4));
      if (entries.length>4) {
        const more = action('Show '+(entries.length-4)+' more candidates',() => {
          more.replaceWith(...entries.slice(4));
          entries[4].querySelector('button')?.focus();
        });
        results.append(more);
      }
      if (result.items[0]) await reviewPlan(result.items[0]);
      else selected.replaceChildren(empty('Select a candidate to review the fee plan.'));
      if (!result.items.length) results.append(empty('No eligible instalments found.'));
      if (followup) {
        const unique = [...new Map(result.items.map(row => [row.plan_id,row])).values()];
        guardianChoices.replaceChildren(el('option',{ value:'' },'Select a fee plan'),
          ...unique.map(row => el('option',{ value:row.plan_id },(row.full_name || row.application_no)+' · '+row.application_no)));
      }
    }
    await load();
    submitForm(lookup,({ q }) => load(q.trim()));
    return { candidates:panel('Match evidence',lookup,results),picked,followup };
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
        el('label',{ class:'choice' },el('input',{ type:'checkbox',required:'' }),'I verified this credit is non-fee income.'),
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

  async function paymentPage(id,resolution) {
    const [payment,accounts] = await Promise.all([api('/payments/'+id),api('/bank-accounts')]);
    const queue = await queuePanel(accounts.items,id);
    async function afterDecision(message,result) {
      if (!result) {
        await open('payment',id);
        notice(message);
        return;
      }
      const position = queueRows.findIndex(row => row.id===id);
      const candidates = new URLSearchParams(queueQuery);
      candidates.delete('state');
      const waiting = await api('/payments?'+candidates).catch(() => null);
      const next = queueRows[position+1]?.id ?? waiting?.items.find(row => row.id!==id)?.id;
      await navigate('bank-reconciliation',next ? { type:'payment',id:next,resolution:result } : { type:'resolved',id,resolution:result },true);
    }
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
    return el('div',{ class:'stack bank-workspace' },mainLink(),resolutionPanel(resolution),
      panel(bankAmount(payment.amount_paise),controls(status(payment.state),buttonTo('Open original import','import',payment.original_import_id)),
        facts(fact('Bank account',payment.account_name),fact('Value date',payment.value_date),
          payment.payer ? fact('Payer',payment.payer) : null,fact('Bank reference',payment.reference),
          payment.narration!=='Masked' && payment.narration ? fact('Narration',payment.narration) : null),
        creditBeneficiary(payment,afterDecision),otherDecision(payment,afterDecision),
        payment.receipts.length ? el('ul',{ class:'bank-timeline' },...payment.receipts.map(row => el('li',{},
          row.receipt_no+' · '+bankAmount(row.amount_paise)+' ',row.reversed && status('reversed'),
          has('accounts.read') && action('View receipt',() => navigate('fee-ledger',{ receiptId:row.id,planId:row.plan_id },true))))) : null,
        ...enrollmentLinks(payment.enrollments)),
      guardianOutcome(payment,afterDecision),
      el('div',{ class:'bank-review-grid' },queue,review?.candidates,review?.picked),review?.followup,
      el('div',{ class:'bank-layout' },panel('Decision history',el('ol',{ class:'bank-timeline' },transitions)),
        panel('Statement appearances',imports)));
  }

  function enrollmentLinks(enrollments=[]) {
    return enrollments.map(row => el('div',{ class:'controls' },
      row.status==='accepted' ? null : status(row.status),
      has('admissions.read') && (row.student_id
        ? action('Open student record',() => navigate('student-record',row.student_id,true))
        : action('Open application',() => navigate('applications',row.application_id,true)))));
  }

  function resolutionPanel(result) {
    if (!result?.receipts?.length) return null;
    return panel('Payment allocated',controls(...result.receipts.map(receipt =>
      action('View '+receipt.receipt_no,() => navigate('fee-ledger',{ receiptId:receipt.id,planId:receipt.plan_id },true)))),
    ...enrollmentLinks(result.enrollments));
  }
  const screens = { import:report,payment:paymentPage,resolved:paymentPage,line };
  return location => location ? screens[location.type](location.id,location.resolution) : home();
}
