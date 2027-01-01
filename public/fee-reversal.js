export function paymentCorrectionUI(ui) {
  const { element:el,api,empty,field,select,submitButton,submitForm,versionOptions } = ui;

  function request(path,version,refresh,bank=false) {
    const details = el('details',{},el('summary',{},'Request reversal'));
    const content = el('div',{ class:'stack','aria-live':'polite' });
    details.append(content);
    let loading = false;
    details.addEventListener('toggle',async () => {
      if (!details.open || loading || content.querySelector('form')) return;
      loading = true;
      content.replaceChildren(empty('Loading finance approvers…'));
      try {
        const { items } = await api(path+'/approvers');
        if (!items.length) {
          content.replaceChildren(empty('No independent finance approver is available for this payment.'));
          return;
        }
        const form = el('form',{},select('Finance approver','approver_id',items.map(row => [row.id,row.name])),
          field('Reason for reversal','reason',{ required:'',minlength:5,maxlength:500 }),
          bank ? el('label',{ class:'choice' },el('input',{ name:'return_to_queue',type:'checkbox' }),
            'Return the payment to the matching queue after approval') : null,
          submitButton('Send for approval'));
        submitForm(form,async ({ approver_id,reason,return_to_queue },current) => {
          const data = { approver_id,reason,confirm:true,...(bank && { return_to_queue:Boolean(return_to_queue) }) };
          await api(path,{ method:'POST',data,...versionOptions(current,data,version) });
          await refresh('Reversal requested. The payment stays posted until Finance approves.');
        });
        content.replaceChildren(form);
      } catch (error) {
        content.replaceChildren(empty(error.message));
      } finally {
        loading = false;
      }
    });
    return details;
  }

  function pending(row,refresh) {
    const summary = 'Reversal awaiting approval';
    if (!row.my_request) return el('span',{ class:'muted' },summary);
    const form = el('form',{},field('Reason for withdrawal','reason',{ required:'',minlength:5,maxlength:500 }),
      submitButton('Withdraw request'));
    submitForm(form,async data => {
      await api('/approvals/'+row.pending_approval_id+'/withdraw',{ method:'POST',data,version:row.approval_version });
      await refresh('Reversal request withdrawn.');
    });
    return el('details',{},el('summary',{},summary),form);
  }

  return { request,pending };
}
