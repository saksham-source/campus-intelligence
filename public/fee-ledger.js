const moneyFormat = new Intl.NumberFormat('en-IN',{ style:'currency',currency:'INR' });
const dayFormat = new Intl.DateTimeFormat('en-IN',{ dateStyle:'medium',timeZone:'UTC' });
export const money = paise => moneyFormat.format(paise/100);
const day = value => dayFormat.format(new Date(value+'T00:00:00Z'));
const methods = [['bank_transfer','Bank transfer'],['cash','Cash'],['card','Card']];
const methodName = value => methods.find(([key]) => value===key)?.[1] ?? value;

export function rupeesToPaise(value) {
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(value)) return 0;
  const [rupees,fraction=''] = value.split('.');
  const paise = Number(rupees)*100+Number(fraction.padEnd(2,'0'));
  return paise<=30000000000 ? paise : 0;
}

export function feeLedgerUI(ui) {
  const { element:el,api,action,notice,field,select,submitButton,submitForm,panel,empty,state,
    appendPages,navigate,versionOptions,currentUser } = ui;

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
        definition('Application',receipt.application_no),definition('Issued',day(receipt.issued_on)),
        definition('Payment date',day(receipt.received_on)),definition('Method',methodName(receipt.method))),
      el('dl',{ class:'fee-lines' },
        ...receipt.allocations.map(row => definition('Instalment '+row.instalment_number,money(row.amount_paise))),
        receipt.credit_paise ? definition('Unapplied credit',money(receipt.credit_paise)) : null,
        definition('Original payment',money(receipt.amount_paise))),
      receipt.reversal_reason ? el('p',{ class:'muted fee-staff-note' },receipt.reversal_reason) : null,
      el('div',{ class:'controls fee-receipt-actions' },
        action('Print receipt',() => window.print(),'primary'),
        el('button',{ type:'button',autofocus:'' },'Close'))].filter(Boolean));
    dialog.querySelector('[autofocus]').addEventListener('click',() => dialog.close());
    document.body.append(dialog);
    dialog.showModal();
  }

  function postForm(plan) {
    const open = plan.instalments.filter(row => row.balance_paise>0);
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
        enrolled:'Payment posted. Enrollment is confirmed.'
      }[result.status] ?? 'Payment posted and receipt issued.');
      receiptDialog(result.receipt);
    },localFeedback);
    return panel('Record a verified payment',form);
  }

  function reversalForm(plan,row) {
    const form = el('form',{},
      field('Reason for reversal','reason',{ required:'',minlength:5,maxlength:500 }),
      submitButton('Confirm reversal'));
    const details = el('details',{},el('summary',{},'Reverse payment'),
      empty('A reversal reopens the affected instalments and flags the application for review.'),form);
    submitForm(form,async ({ reason }) => {
      await api('/fee-payments/'+row.payment_id+'/reversal',{
        method:'POST',version:plan.version,data:{ reason,confirm:true }
      });
      await navigate('fee-ledger',plan.id,true);
      notice('Payment reversed and ledger updated.');
    });
    return details;
  }

  function receiptRow(plan,row) {
    const open = action('View receipt',async () => receiptDialog(await api('/fee-receipts/'+row.id),open));
    return el('li',{ class:'fee-receipt-row' },
      el('div',{},el('strong',{},row.receipt_no),el('div',{ class:'muted' },day(row.issued_on)+' · '+methodName(row.method))),
      el('strong',{ class:'fee-amount' },money(row.amount_paise)),
      row.reversed_at ? state('reversed') : null,
      open,
      row.can_reverse ? reversalForm(plan,row) : null,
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
        el('div',{},el('strong',{},row.receipt_no),el('p',{ class:'muted' },money(row.amount_paise))),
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
    await receiptPage();
    const schedule = panel('Instalment schedule',el('ol',{ class:'fee-schedule' },plan.instalments.map(row =>
      el('li',{},
        el('div',{},el('h3',{},'Instalment '+row.number),el('p',{ class:'muted' },'Due '+day(row.due_on))),
        el('dl',{ class:'fee-schedule-amounts' },
          definition('Demand',money(row.amount_paise)),definition('Applied',money(row.paid_paise)),
          definition('Outstanding',money(row.balance_paise))),
        el('progress',{ value:row.paid_paise,max:row.amount_paise || 1,'aria-label':'Instalment '+row.number+' applied' })))));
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
      legacy,el('dl',{ class:'fee-summary-amounts' },
        definition('Outstanding',money(plan.balance_paise)),
        definition('Fee income collected',money(plan.fee_income_paid_paise)),
        definition('Unapplied credit',money(plan.unapplied_credit_paise)),
        definition('Refundable deposit',money(plan.deposit_paid_paise)+' of '+money(terms.deposit_paise))));
    const consent = currentUser().permissions.includes('applications.own.read') ? guardianConsent(plan) : null;
    const paymentPanel = plan.can_post && plan.balance_paise>0 ? postForm(plan) : null;
    const staff = currentUser().permissions.includes('accounts.read');
    const earlier = staff ? await legacyReceipts(plan) : null;
    const work = el('div',{ class:'fee-ledger-grid' },
      el('div',{ class:'stack' },schedule,history,earlier),el('div',{ class:'stack' },paymentPanel,snapshot,consent));
    return el('div',{ class:'stack fee-ledger',lang:'en' },
      el('div',{ class:'controls' },action(staff ? 'Back to fee plans' : 'Back to application',
        () => staff ? navigate('fee-ledger',null,true) : navigate('my-applications',plan.application_id,true)),
      action('Refresh ledger',() => navigate('fee-ledger',id,true)),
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
    return el('div',{ class:'stack fee-ledger' },
      action('Bank reconciliation',() => navigate('bank-reconciliation',null,true)),panel('Fee plans',form,results));
  }

  return id => id ? ledger(id) : list();
}
