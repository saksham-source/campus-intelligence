import { icon } from './workspace-visuals.js';
import { paymentCorrectionUI } from './fee-reversal.js';

const moneyFormat = new Intl.NumberFormat('en-IN',{ style:'currency',currency:'INR' });
const dayFormat = new Intl.DateTimeFormat('en-IN',{ dateStyle:'medium',timeZone:'UTC' });
export const money = paise => moneyFormat.format(paise/100);
const day = value => dayFormat.format(new Date(value+'T00:00:00Z'));
const methods = [['bank_transfer','Bank transfer'],['cash','Cash'],['card','Card']];
const methodName = value => ({ credit:'Credit application',legacy:'Earlier receipt',gateway:'Sandbox gateway' })[value] ?? methods.find(([key]) => value===key)?.[1] ?? value;

export function rupeesToPaise(value) {
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(value)) return 0;
  const [rupees,fraction=''] = value.split('.');
  const paise = Number(rupees)*100+Number(fraction.padEnd(2,'0'));
  return paise<=30000000000 ? paise : 0;
}

export function feeLedgerUI(ui) {
  const { element:el,api,action,notice,field,select,submitButton,submitForm,panel,empty,state,
    appendPages,navigate,versionOptions,currentUser,adjustmentControl } = ui;
  const correction = paymentCorrectionUI(ui);

  function definition(label,value) {
    return el('div',{},el('dt',{},label),el('dd',{},value));
  }

  function receiptDialog(receipt,trigger=document.activeElement) {
    const dialog = el('dialog',{ class:'fee-receipt','aria-labelledby':'fee-receipt-heading' });
    dialog.addEventListener('close',() => {
      dialog.remove();
      if (trigger?.isConnected) trigger.focus();
      else document.getElementById('page-title').focus();
    },{ once:true });
    dialog.append(...[
      el('header',{ class:'fee-receipt-header' },
        el('p',{ class:'muted' },receipt.institution),
        el('h2',{ id:'fee-receipt-heading' },'Payment receipt'),
        el('strong',{},receipt.receipt_no),receipt.reversed_at ? state('reversed') : null),
      el('dl',{ class:'fee-receipt-facts' },
        receipt.application_no ? definition('Application',receipt.application_no) : null,definition('Issued',day(receipt.issued_on)),
        receipt.received_on ? definition('Payment date',day(receipt.received_on)) : null,definition('Method',methodName(receipt.method))),
      el('dl',{ class:'fee-lines' },
        ...receipt.allocations.map(row => definition([row.application_no,'Instalment '+row.instalment_number].filter(Boolean).join(' · '),money(row.amount_paise))),
        receipt.credit_paise ? definition('Unapplied credit',money(receipt.credit_paise)) : null,
        receipt.unapplied_paise ? definition('Unapplied at issue',money(receipt.unapplied_paise)) : null,
        definition('Original receipt amount',money(receipt.amount_paise))),
      receipt.reversal_reason ? el('p',{ class:'muted fee-staff-note' },receipt.reversal_reason) : null,
      el('div',{ class:'controls fee-receipt-actions' },
        el('a',{ href:'/api/v1/fee-receipts/'+receipt.id+'/pdf',download:'' },'Download PDF'),
        action('Print receipt',() => window.print()),
        el('button',{ type:'button',autofocus:'' },'Close'))].filter(Boolean));
    dialog.querySelector('[autofocus]').addEventListener('click',() => dialog.close());
    document.body.append(dialog);
    dialog.showModal();
  }

  function postForm(plan) {
    const open = plan.instalments.filter(row => row.balance_paise>0).sort((a,b) => a.due_on.localeCompare(b.due_on) || a.number-b.number);
    const amount = field('Amount in rupees','amount_paise',{
      inputmode:'decimal',required:'',maxlength:12,pattern:'[0-9]{1,9}(\\.[0-9]{1,2})?',autocomplete:'off'
    });
    const note = field('How did you verify this payment?','verification_note',{ required:'',minlength:5,maxlength:300 });
    const confirmation = el('label',{ class:'choice' },el('input',{ name:'confirm',type:'checkbox',required:'' }),
      'I verified this payment against the source.');
    const allocation = select('Apply to','instalment_number',[
      ['earliest','Earliest outstanding instalments'],
      ...open.map(row => [String(row.number),'Instalment '+row.number+' · '+money(row.balance_paise)])
    ]);
    const preview = el('p',{ class:'fee-payment-preview muted','aria-live':'polite','aria-atomic':'true' });
    const localFeedback = el('p',{ id:'fee-post-feedback',class:'feedback',role:'status' });
    const form = el('form',{},el('div',{ class:'fee-payment-fields' },amount,
      field('Date received','received_on',{ type:'date',required:'',value:plan.today,max:plan.today })),
      select('Payment method','method',methods),
      field('Payment reference','reference',{
        required:'',minlength:3,maxlength:80,pattern:'[A-Za-z0-9][A-Za-z0-9._\\/\\-]{2,79}',autocomplete:'off'
      }),allocation,note,preview,confirmation,submitButton('Post payment and issue receipt'),localFeedback);
    function updatePreview() {
      const tender = rupeesToPaise(form.elements.amount_paise.value);
      const target = form.elements.instalment_number.value;
      let remaining = tender;
      const proposed = [];
      for (const row of open) {
        if (target!=='earliest' && String(row.number)!==target) continue;
        const applied = Math.min(remaining,row.balance_paise);
        if (!applied) break;
        proposed.push('Instalment '+row.number+' '+money(applied));
        remaining -= applied;
      }
      if (tender) proposed.push('Unapplied credit '+money(remaining));
      preview.textContent = proposed.join(' · ');
    }
    form.addEventListener('input',updatePreview);
    submitForm(form,async (data,current) => {
      const paise = rupeesToPaise(data.amount_paise);
      if (!paise) {
        form.elements.amount_paise.focus();
        throw new Error('Enter a positive amount in rupees with up to two decimal places.');
      }
      const body = { ...data,amount_paise:paise,confirm:true };
      if (data.instalment_number==='earliest') delete body.instalment_number;
      else body.instalment_number = Number(data.instalment_number);
      const result = await api('/fee-plans/'+plan.id+'/payments',{
        method:'POST',data:body,...versionOptions(current,body,plan.version)
      });
      await navigate('fee-ledger',plan.id,true);
      notice({
        finance_review:'Payment posted. Admissions needs to review the seat entitlement.',
        enrollment_pending:'Receipt issued. Enrollment is pending.',
        enrolled:'Payment posted. Enrollment is confirmed.'
      }[result.status] ?? 'Payment posted and receipt issued.');
      receiptDialog(result.receipt);
    },localFeedback);
    return panel('Record a verified payment',form);
  }

  function receiptRow(plan,row) {
    const open = action('View receipt',async () => receiptDialog(await api('/fee-receipts/'+row.id),open));
    const refresh = async message => { await navigate('fee-ledger',plan.id,true); notice(message); };
    return el('li',{ class:'fee-receipt-row' },
      el('div',{},el('strong',{},row.receipt_no),el('div',{ class:'muted' },day(row.issued_on)+' · '+methodName(row.method))),
      el('strong',{ class:'fee-amount' },money(row.amount_paise)),
      row.reversed_at ? state('reversed') : null,
      open,
      row.can_request_refund && adjustmentControl(plan,{ payment_id:row.payment_id }),
      row.pending_approval_id ? correction.pending(row,refresh) : null,
      row.can_request_reversal ? correction.request('/fee-payments/'+row.payment_id+'/reversal',plan.version,refresh) : null,
      row.bank_payment_id ? action('Open bank payment',() => navigate('bank-reconciliation',{ type:'payment',id:row.bank_payment_id },true)) : null);
  }

  function guardianConsent(plan) {
    const details = el('details',{},el('summary',{},'Authorize a guardian phone contact'));
    const content = el('div',{ class:'stack' });
    details.append(content);
    async function load() {
      const { contact,suggested } = await api('/fee-plans/'+plan.id+'/guardian-contact');
      const draft = contact ?? suggested;
      const form = el('form',{},
        field('Guardian name','name',{ required:'',maxlength:120,value:draft?.name }),
        field('Phone','phone',{ type:'tel',required:'',pattern:'\\+?[0-9]{10,15}',value:draft?.phone }),
        el('label',{ class:'choice' },el('input',{ type:'checkbox',required:'' }),
          'I authorize Accounts to call this person about payments on this application.'),
        submitButton('Save authorization'));
      submitForm(form,async data => {
        await api('/fee-plans/'+plan.id+'/guardian-contact',{ method:'PUT',data:{ ...data,authorized:true } });
        details.open = false;
        notice('Guardian contact authorized.');
      });
      content.replaceChildren(form);
      if (contact) content.append(action('Withdraw authorization',async () => {
        await api('/fee-plans/'+plan.id+'/guardian-contact',{ method:'PUT',data:{ authorized:false } });
        details.open = false;
        notice('Guardian contact authorization withdrawn.');
      }));
    }
    details.addEventListener('toggle',() => {
      if (details.open) void load().catch(error => notice(error.message,true));
      else content.replaceChildren();
    });
    return details;
  }

  async function legacyReceipts(plan) {
    const path = '/fee-plans/'+plan.id+'/legacy-receipts';
    const first = await api(path);
    if (!first.items.length) return null;
    const list = el('div',{ class:'stack' });
    function render(row) {
      const form = el('form',{},
        field('Reconciliation reason','reason',{ required:'',minlength:5,maxlength:500 }),
        el('label',{ class:'choice' },el('input',{ type:'checkbox',required:'' }),
          'I verified the original receipt against the accounting record.'),
        submitButton('Apply to outstanding instalments'));
      submitForm(form,async ({ reason }) => {
        await api(path+'/'+row.id+'/reconciliation',{
          method:'POST',version:plan.version,data:{ reason,confirm:true }
        });
        await navigate('fee-ledger',plan.id,true);
        notice('Earlier receipt reconciled.');
      });
      return el('article',{ class:'bank-list-row' },
        el('div',{},el('strong',{},row.receipt_no),el('p',{ class:'muted' },money(row.amount_paise)),
          action('View receipt',async () => receiptDialog(await api('/fee-receipts/'+row.id)))),
        row.reconciled_at ? state('reconciled') : first.can_reconcile ? el('details',{},
          el('summary',{},'Reconcile receipt'),form) : state('pending'));
    }
    list.append(...first.items.map(render));
    if (first.next_cursor) {
      const next = action('Load more earlier receipts',async () => {
        await appendPages(list,path,render,first.next_cursor);
        next.remove();
      });
      list.append(next);
    }
    return panel('Earlier receipts',list);
  }

  async function creditHistory(plan) {
    const list = el('ul',{ class:'fee-receipt-list' });
    const section = panel('Credit history',list);
    const path = '/fee-plans/'+plan.id+'/credits';
    const item = source => {
      const open = source.receipt_id
        ? action('View source receipt',async () => receiptDialog(await api('/fee-receipts/'+source.receipt_id),open))
        : el('span',{ class:'muted' },'Source receipt '+source.source_receipt_no);
      const available = Math.min(source.balance_paise,plan.balance_paise);
      const apply = plan.can_post && available>0;
      const controls = apply ? el('form',{},
        field('Amount in rupees','amount',{ required:'',inputmode:'decimal',value:String(available/100) }),
        select('Apply to','target',[['','Earliest outstanding instalments'],
          ...plan.instalments.filter(row => row.balance_paise>0).map(row => [String(row.number),'Instalment '+row.number])]),
        field('Verification note','verification_note',{ required:'',minlength:5,maxlength:300 }),
        submitButton('Apply credit and issue receipt')) : null;
      if (controls) submitForm(controls,async ({ amount,target,verification_note },form) => {
        const amount_paise = rupeesToPaise(amount);
        if (!amount_paise) throw new Error('Enter a positive rupee amount with up to two decimal places.');
        const data = { amount_paise,verification_note,confirm:true,...(target && { instalment_number:Number(target) }) };
        const result = await api(path+'/'+source.id+'/applications',{ method:'POST',data,...versionOptions(form,data,plan.version) });
        await navigate('fee-ledger',plan.id,true);
        notice(result.status==='enrollment_pending' ? 'Credit applied. Enrollment is pending.' : 'Credit applied.');
        receiptDialog(result.receipt);
      });
      return el('li',{ class:'stack' },el('dl',{ class:'fee-lines' },
        definition('Credit recorded',money(source.amount_paise)),definition('Available',money(source.balance_paise))),
        source.reversed_at ? state('reversed') : null,open,
        source.applications.length ? el('ul',{},...source.applications.map(applied => el('li',{},
          applied.receipt_no+' · '+money(applied.amount_paise),applied.reversed_at ? state('reversed') : null))) : null,
        controls ? el('details',{},el('summary',{},'Apply credit'),controls) : null);
    };
    async function load(cursor,more) {
      const result = await api(path+(cursor ? '?cursor='+encodeURIComponent(cursor) : ''));
      list.append(...result.items.map(item));
      more?.remove();
      if (result.next_cursor) {
        const next = action('Load more credits',() => load(result.next_cursor,next));
        section.append(next);
      }
    }
    await load();
    return list.children.length ? section : null;
  }

  function shareReceipts(plan) {
    const form = el('form',{},
      field('Guardian account ID','guardian',{ required:'',minlength:36,maxlength:36,autocapitalize:'off' }),
      select('Receipt access','access',[['grant','Grant access'],['revoke','Revoke access']]),
      submitButton('Save receipt access'));
    submitForm(form,async ({ guardian,access }) => {
      await api('/fee-plans/'+plan.id+'/guardian-access/'+encodeURIComponent(guardian),{
        method:'PUT',data:{ authorized:access==='grant' }
      });
      notice(access==='grant' ? 'Guardian receipt access granted.' : 'Guardian receipt access revoked.');
    });
    return el('details',{},el('summary',{},'Share the ledger and receipts with a guardian'),
      empty('Ask the guardian for the account ID shown on their Fee ledger page.'),form);
  }

  async function correctionsHistory(id) {
    const path = '/fee-plans/'+id+'/correction-history';
    const first = await api(path);
    if (!first.items.length) return null;
    const date = new Intl.DateTimeFormat('en-IN',{ dateStyle:'medium',timeZone:currentUser().organization.timezone });
    const row = item => el('li',{ class:'fee-receipt-row' },
      el('div',{},el('strong',{},item.kind==='refund' ? 'Refund' : 'Waiver'),
        el('div',{ class:'muted' },[item.receipt_no,item.instalment_number && 'Instalment '+item.instalment_number,
          date.format(new Date(item.executed_at))].filter(Boolean).join(' · '))),
      el('strong',{ class:'fee-amount' },money(item.amount_paise)));
    const list = el('ul',{ class:'fee-receipt-list' },...first.items.map(row));
    if (first.next_cursor) {
      const more = action('Load earlier corrections',async () => {
        await appendPages(list,path,row,first.next_cursor);
        more.remove();
      });
      return panel('Recorded corrections',list,more);
    }
    return panel('Recorded corrections',list);
  }

  async function startSandbox(plan,row) {
    const data = { instalment_number:row.number };
    const order = await api('/fee-plans/'+plan.id+'/gateway-orders',{
      method:'POST',data,key:crypto.randomUUID()
    });
    history.replaceState(null,'',order.payment_link);
    await navigate('payment-checkout',order.id,true);
  }

  async function checkout(id) {
    const order = await api('/gateway-orders/'+id);
    const messages = {
      awaiting_payment:'This sandbox uses synthetic funds. Confirm to simulate a provider payment.',
      verifying:'The provider is verifying the payment. Check again before paying the instalment.',
      paid:'Payment confirmed. Your receipt is ready.',
      review:'Accounts is reviewing the provider response. Keep the payment reference.',
      expired:'The payment link has expired. Check the current balance in the ledger.'
    };
    const back = action('Back to fee ledger',() => {
      history.replaceState(null,'','/');
      return navigate('fee-ledger',order.plan_id,true);
    });
    return el('div',{ class:'stack gateway-checkout' },back,
      panel('Sandbox payment',el('p',{ role:'status' },messages[order.status]),
        el('dl',{ class:'fee-lines' },definition('Instalment',String(order.instalment_number)),
          definition('Amount',money(order.amount_paise)),definition('Payment reference',order.reference)),
        el('div',{ class:'controls' },
          order.status==='awaiting_payment' && action('Simulate payment',async () => {
            await api('/gateway-orders/'+id+'/simulated-capture',{ method:'POST',data:{} });
            await navigate('payment-checkout',id,true);
          },'primary'),
          order.status==='verifying' && action('Check payment status',() => navigate('payment-checkout',id,true)),
          order.receipt_id && action('View receipt',() => navigate('fee-ledger',{ receiptId:order.receipt_id,planId:order.plan_id },true)))));
  }

  async function ledger(id) {
    const plan = await api('/fee-plans/'+id);
    const list = el('ul',{ class:'fee-receipt-list' });
    const history = panel('Receipts',list);
    async function receiptPage(cursor,button) {
      const page = await api('/fee-plans/'+id+'/receipts'+(cursor ? '?cursor='+encodeURIComponent(cursor) : ''));
      if (!cursor && page.items.length===0) history.append(empty('No receipts have been issued.'));
      const rows = page.items.map(row => receiptRow(plan,row));
      list.append(...rows);
      button?.remove();
      if (page.next_cursor) {
        const more = action('Load more receipts',() => receiptPage(page.next_cursor,more));
        history.append(more);
      }
      if (button) rows[0]?.querySelector('button')?.focus();
    }
    const [,recordedCorrections] = await Promise.all([receiptPage(),correctionsHistory(id)]);
    const schedule = panel('Instalment schedule',el('ol',{ class:'fee-schedule' },plan.instalments.map(row =>
      el('li',{},
        el('div',{},el('h3',{},'Instalment '+row.number),el('p',{ class:'muted' },'Due '+day(row.due_on))),
        el('dl',{ class:'fee-schedule-amounts' },
          definition('Demand',money(row.amount_paise)),definition('Applied',money(row.paid_paise)),
          row.waived_paise>0 ? definition('Waived',money(row.waived_paise)) : null,
          definition('Outstanding',money(row.balance_paise))),
        el('progress',{ value:row.paid_paise,max:row.amount_paise || 1,'aria-label':'Instalment '+row.number+' applied' }),
        plan.can_pay && row.balance_paise>0 && action('Pay instalment '+row.number,() => startSandbox(plan,row))))));
    const terms = plan.terms;
    const snapshot = panel('Approved fee structure',el('dl',{ class:'fee-lines' },
      ...terms.lines.map(line => definition(line.label,money(line.amount_paise))),
      terms.scholarship ? definition(terms.scholarship.tuition_percent+'% tuition scholarship','−'+money(terms.scholarship.amount_paise)) : null,
      definition('Net fees excluding deposit',money(terms.payable_paise-terms.deposit_paise)),
      definition('Total payable',money(terms.payable_paise))));
    const legacy = plan.legacy_receipts ? el('p',{ class:'fee-legacy-alert',role:'status' },
      'Earlier receipts need reconciliation. Outstanding balances are provisional and payment posting is paused.') : null;
    const summary = el('section',{ class:'fee-summary','aria-labelledby':'fee-ledger-person' },
      el('div',{ class:'fee-summary-title' },
        el('div',{},el('h2',{ id:'fee-ledger-person' },plan.full_name || plan.application_no),
          el('p',{ class:'muted' },[plan.application_no,plan.campus,plan.section,plan.student_no].filter(Boolean).join(' · '))),
        state(plan.closed_at ? 'closed' : plan.status)),
      plan.enrollment_state==='enrollment_pending' ? el('p',{ role:'status' },'First instalment paid. Enrollment is pending.') : null,
      plan.enrollment_state==='finance_review' ? el('p',{ role:'status' },'Staff are reviewing the enrollment.') : null,
      legacy,el('dl',{ class:'fee-summary-amounts' },
        definition('Outstanding',money(plan.balance_paise)),
        definition('Fee income collected',money(plan.fee_income_paid_paise)),
        definition('Unapplied credit',money(plan.unapplied_credit_paise)),
        definition('Refundable deposit',money(plan.deposit_paid_paise)+' of '+money(terms.deposit_paise))));
    const consent = currentUser().permissions.includes('applications.own.read') ? guardianConsent(plan) : null;
    const canSeeStudent = plan.student_id && currentUser().permissions.includes('admissions.read');
    const corrections = plan.can_request_adjustment && panel('Fee corrections',
      adjustmentControl(plan),action('View finance requests',() => navigate('finance-approvals',{ planId:id },true)));
    const paymentPanel = plan.can_post && plan.balance_paise>0 ? postForm(plan) : null;
    const staff = currentUser().permissions.includes('accounts.read');
    const [earlier,credits] = await Promise.all([staff ? legacyReceipts(plan) : null,creditHistory(plan)]);
    const own = currentUser().permissions.includes('applications.own.read');
    const share = own && plan.student_id ? shareReceipts(plan) : null;
    const work = el('div',{ class:'fee-ledger-grid' },
      el('div',{ class:'stack' },schedule,history,recordedCorrections,credits,earlier),el('div',{ class:'stack' },paymentPanel,corrections,snapshot,consent,share));
    const back = action(own && !staff ? 'Back to application' : 'Back to fee plans',
      () => own && !staff ? navigate('my-applications',plan.application_id,true) : navigate('fee-ledger',null,true));
    back.prepend(icon('arrow-left'));
    return el('div',{ class:'stack fee-ledger',lang:'en' },
      el('div',{ class:'controls' },back,action('Refresh ledger',() => navigate('fee-ledger',id,true)),
        canSeeStudent && action('Open student record',() => navigate('student-record',plan.student_id,true)),
        paymentPanel && action('Record payment',() => paymentPanel.querySelector('input').focus(),'fee-payment-jump')),
      summary,work);
  }

  async function list() {
    const results = el('div',{ class:'fee-plan-results' });
    const form = el('form',{ class:'fee-search' },
      field('Find by name, application or student number','q',{ type:'search',maxlength:120 }),
      submitButton('Search'));
    const render = row => el('article',{ class:'fee-plan-row' },
      el('div',{},el('h3',{},row.full_name || row.application_no),
        el('p',{ class:'muted' },[row.application_no,row.campus,row.section,row.student_no].filter(Boolean).join(' · '))),
      state(row.closed_at ? 'closed' : row.status),
      action('Open ledger',() => navigate('fee-ledger',row.id,true)));
    await appendPages(results,'/fee-plans',render);
    submitForm(form,async ({ q }) => {
      const next = el('div');
      await appendPages(next,'/fee-plans?q='+encodeURIComponent(q.trim()),render);
      results.replaceChildren(...next.childNodes);
    });
    const permissions = currentUser().permissions;
    const account = permissions.includes('fees.linked.read') ? panel('Guardian account ID',
      el('code',{},currentUser().id),empty('Share this ID with your student to link their fee plan.')) : null;
    return el('div',{ class:'stack fee-ledger' },account,
      permissions.includes('accounts.read') ? action('Bank reconciliation',() => navigate('bank-reconciliation',null,true)) : null,
      panel('Fee plans',form,results));
  }

  async function load(location) {
    if (!location) return list();
    if (typeof location==='string') return ledger(location);
    const receipt = await api('/fee-receipts/'+location.receiptId);
    const open = action('Open printable receipt',() => receiptDialog(receipt,open),'primary');
    return panel(receipt.receipt_no,open,
      el('a',{ href:'/api/v1/fee-receipts/'+receipt.id+'/pdf',download:'' },'Download receipt PDF'),
      receipt.plan_id ? action('Open fee ledger',() => navigate('fee-ledger',receipt.plan_id,true)) : null);
  }
  return { load,checkout };
}
