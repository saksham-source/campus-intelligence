const reviewStates = ['submitted','in_review','eligible','not_eligible'];
export const applicationStages = ['draft',...reviewStates,'offered','accepted','enrolled','rejected','withdrawn','expired','merged'];

const formatMoney = new Intl.NumberFormat('en-IN',{ style:'currency',currency:'INR',maximumFractionDigits:2 });
const money = paise => formatMoney.format(paise/100);
const reasonAttrs = { required:'',minlength:5,maxlength:500 };

export function admissionDecisionUI(ui) {
  const { element:el,api,has,action,notice,submitForm,submitButton,field,select,panel,table,state,details,
    checkbox,textArea,empty,when,refresh,navigate,applicantText=value=>value,voiceInput=()=>null } = ui;

  function post(app, verb, data) {
    if (app.offer_approval && ['offer','reject'].includes(verb)) {
      return api('/approvals/'+app.offer_approval.id+'/decision',{ method:'POST',version:app.version,
        data:{ ...data,decision:verb==='offer' ? 'approve' : 'reject' } });
    }
    return api('/applications/'+app.id+'/'+verb,{ method:'POST',version:app.version,data });
  }

  function reasonForm(label,button,run) {
    const form = el('form',{},textArea(label,'reason',reasonAttrs),submitButton(button));
    submitForm(form,run);
    return form;
  }

  function offerTerms(app,t=value=>value) {
    const offer = app.offer;
    const plan = offer.fee_plan;
    const terms = plan.terms;
    return panel(t('Admission offer'),
      el('p',{},offer.reason),
      table([t('Section'),t('Reply and payment deadline'),t('Seat hold')],[[offer.section,when(offer.reply_by),state(offer.hold_status)]]),
      table([t('Fee head'),t('Approved amount')],terms.lines.map(line => [line.label,money(line.amount_paise)])),
      el('p',{},'Total '+money(terms.total_paise)+' · Payable '+money(terms.payable_paise)),
      terms.scholarship ? el('p',{},'Scholarship '+terms.scholarship.code+' · '+money(terms.scholarship.amount_paise)+' off tuition') : null,
      terms.deposit_paise > 0 ? el('p',{},'Refundable deposit '+money(terms.deposit_paise)) : null,
      table([t('Instalment'),t('Due on'),t('Amount')],terms.instalments.map(row => [String(row.number),row.due_on,money(row.amount_paise)])),
      app.enrollment_state==='enrollment_pending' ? el('p',{ role:'status' },t('First instalment paid. Enrollment is pending.')) : null,
      app.enrollment_state==='finance_review' ? el('p',{ role:'status' },t('Staff are reviewing the enrollment.')) : null,
      app.status === 'enrolled' && app.enrollment ? el('p',{},'Student number '+app.enrollment.student_no) : null);
  }

  function registrarOffer(app,tab) {
    const fee = app.fee_structure;
    const options = (app.sections ?? []).map(section => [section.id,section.name+' · '+section.free_seats+' free']);
    if (!fee || !options.length) return empty('Set up a section and an approved fee structure before making an offer.');
    const choices = [['','No scholarship'],...(fee.scholarships ?? []).map(row => [row.code,row.code+' · '+row.tuition_percent+'% off tuition'])];
    const award = select('Scholarship','scholarship_code',choices);
    award.querySelector('select').required = false;
    const sectionField = select('Section','section_id',[['','Choose a section'],...options]);
    const deadline = field('Reply and payment deadline','reply_by',{ type:'datetime-local',required:'' });
    const waitSpot = el('div');
    let fullSection = null;
    const waiting = reasonForm('Waiting-list reason visible to the applicant','Place on waiting list',async ({ reason }) => {
      await post(app,'waitlist',{ section_id:fullSection,reason });
      await refresh(tab,app.id);
      notice('Waiting-list decision recorded.');
    });
    const form = el('form',{},sectionField,deadline,
      empty('Enter the reply deadline in '+Intl.DateTimeFormat().resolvedOptions().timeZone+' time.'),
      award,textArea('Offer reason visible to the applicant','reason',reasonAttrs),submitButton('Approve offer'));
    sectionField.addEventListener('change',() => {
      waitSpot.replaceChildren();
      fullSection = null;
    });
    submitForm(form,async ({ reply_by,scholarship_code,...data }) => {
      try {
        await post(app,'offer',{ ...data,reply_by:new Date(reply_by).toISOString(),fee_structure_id:fee.id,
          scholarship_code:scholarship_code || null });
      } catch (error) {
        if (error.code === 'NO_SEAT' && !app.waiting_list) {
          fullSection = data.section_id;
          waitSpot.replaceChildren(el('h3',{},'Record a waiting-list decision'),waiting);
        }
        throw error;
      }
      await refresh(tab,app.id);
      notice('The offer and seat hold are recorded.');
    });
    return el('div',{ class:'stack' },details('Make an admission offer',
      table(['Approved fee head','Amount'],fee.lines.map(line => [line.label,money(line.amount_paise)])),
      form,waitSpot));
  }

  function reviewPanel(app,tab) {
    const sections = app.sections ?? [];
    const active = reviewStates.includes(app.status);
    if (!active && !sections.length) return null;
    const canRecommend = has('offers.recommend') && !app.deadline_passed;
    const registrar = has('applications.review') && !app.deadline_passed && active
      && (!app.offer_approval || app.offer_approval.can_decide);
    const choices = (app.registrars ?? []).map(person => [person.id,person.name]);
    const recommendation = el('form',{},select('Deciding registrar','approver_id',[['','Choose a registrar'],...choices]),
      submitButton(app.recommended ? 'Reassign recommendation' : 'Save eligibility recommendation'));
    submitForm(recommendation,async data => {
      await post(app,'recommend',data);
      await navigate('applications',{ stage:'review',q:app.application_no },true);
      notice('Recommendation recorded. The registrar can now decide.');
    });
    const checks = app.eligibility?.checks ?? [];
    const decisionReason = verb => reasonForm('Reason visible to the applicant',
      verb === 'reject' ? 'Record final rejection' : 'Send information request',async data => {
        await post(app,verb,data);
        await refresh(tab,app.id);
        notice(verb === 'reject' ? 'Final rejection recorded.' : 'Information request sent to the applicant.');
      });
    return panel(active ? 'Eligibility and decision' : 'Seat availability',
      active && app.blocking_documents.length ? el('div',{},el('p',{},'Eligibility is waiting for these documents.'),
        el('ul',{},app.blocking_documents.map(doc => el('li',{},doc.name+' · '+doc.status)))) : null,
      active && app.eligibility_issue ? empty(app.eligibility_issue) : null,
      active && checks.length ? table(['Rule','Required','Measured','Result'],
        checks.map(check => [check.rule,check.required,check.measured,check.passed ? 'Pass' : 'Fail'])) : null,
      active && app.recommended ? el('p',{},'Recommendation: '+(app.eligibility?.status === 'eligible' ? 'Eligible' : 'Not eligible')) : null,
      sections.length ? table(['Section','Capacity','Enrolled','Active holds','Free seats','Next waiting applicant'],
        sections.map(section => [section.name,section.capacity,section.enrolled,section.active_holds,section.free_seats,
          section.next_candidate ? action('Review '+section.next_candidate.application_no,() => refresh(tab,section.next_candidate.id)) : '—'])) : null,
      canRecommend && app.status === 'submitted' ? action('Start document review',async () => {
        await post(app,'start-review',{});
        await refresh(tab,app.id);
      }) : null,
      canRecommend && app.status!=='submitted' && checks.length
        ? choices.length ? recommendation : empty('An active registrar is needed before you can recommend this application.') : null,
      registrar && app.status === 'eligible' && !app.blocking_documents.length && has('offers.decide') ? registrarOffer(app,tab) : null,
      registrar ? details('Request more information',decisionReason('request-information')) : null,
      registrar && has('applications.reject') ? details('Record a final rejection',decisionReason('reject')) : null);
  }

  function render(app, tab, own) {
    if (app.anonymized) return null;
    const t = own ? applicantText : value=>value;
    const offer = app.offer ? offerTerms(app,t) : null;
    if (own && offer && app.offer.fee_plan.collectible_at) {
      offer.append(action(t('View fee ledger'),() => navigate('fee-ledger',app.offer.fee_plan.id,true)));
    }
    const accept = own && app.status === 'offered' && app.offer?.hold_active && has('applications.own.accept');
    if (accept) {
      const form = el('form',{},checkbox(t('I accept this offer and the fee terms'),'confirm',true),submitButton(t('Accept offer')));
      submitForm(form,async () => {
        await post(app,'accept',{ confirm:true });
        await refresh(tab,app.id);
        notice(t('Offer accepted.'));
      });
      offer.append(form);
    }
    const canWithdraw = own && !app.deadline_passed && has('applications.own.withdraw') &&
      ['draft',...reviewStates,'offered','accepted'].includes(app.status);
    let withdrawal;
    if (canWithdraw) {
      const reason = textArea(t('Why are you withdrawing?'),'reason',reasonAttrs);
      const form = el('form',{},reason,voiceInput(el,reason.querySelector('textarea'),t),
        checkbox(t('I confirm that I want to close this application'),'confirm',true),
        submitButton(t('Confirm withdrawal')));
      submitForm(form,async ({ reason }) => {
        await post(app,'withdraw',{ confirm:true,reason });
        await refresh(tab,app.id);
        notice(t('Application withdrawn.'));
      });
      withdrawal = panel(t('Withdrawal'),details(t('Withdraw application'),form));
    }
    return el('div',{ class:'stack' },
      app.waiting_list ? panel(t('Waiting list'),el('p',{},app.waiting_list.section+' · '+app.waiting_list.reason)) : null,
      offer,own ? null : reviewPanel(app,tab),withdrawal);
  }

  return { render };
}
