const reasons = {
  eligible:'Eligible',unlinked:'No guardian link',unverified:'Unverified guardian account',
  suspended:'Suspended link',consent_required:'Consent required',inactive_enrollment:'Inactive enrollment',
  already_delivered:'Already delivered'
};
const weekdays = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const time = minutes => String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');

export function scheduleNoticesUI({ element:el,api,action,notice,has,field,select,submitForm,submitButton,panel,empty,state,date }) {
  const post = (path,data)=>api(path,{ method:'POST',data });
  const kind = row=>row.kind==='publication' ? 'Timetable update' : 'Enrollment confirmation';
  const muted = message=>el('p',{ class:'muted' },message);

  function linkForm() {
    const feedback = el('p',{ class:'phase-feedback','aria-live':'polite' });
    const form = el('form',{ class:'stack' },
      el('div',{ class:'phase-fields' },
        field('Student number','student_no',{ maxlength:100,required:'' }),
        field('Guardian account email','guardian_email',{ type:'email',maxlength:254,required:'' }),
        select('Decision','action',[['verify','Verify link'],['suspend','Suspend link']],'verify')),
      field('Verification reference or reason','reason',{ minlength:10,maxlength:300,required:'' }),
      submitButton('Save guardian link'));
    submitForm(form,async data=>{
      const result = await api('/notices/guardian-links',{ method:'PUT',data });
      notice(result.id ? (result.action==='verify' ? 'Guardian link verified. The student can now choose to share.' :
        'Guardian access suspended.') : 'That link is already in the selected state.',false,feedback);
      form.reset();
    },feedback);
    return el('details',{ class:'schedule-link-form' },el('summary',{},'Manage guardian links'),
      muted('Verify the guardian’s identity using the institution’s approved process before linking their portal account.'),
      form,feedback);
  }

  async function staff() {
    const root = el('div',{ class:'stack' });
    const queue = el('div',{ class:'stack','aria-label':'Schedule notice queue' });
    const load = async(cursor=null)=>{
      const data = await api('/notices/schedule'+(cursor ? '?cursor='+encodeURIComponent(cursor) : ''));
      const entries = data.items.map(row=>{
        const detail = el('div',{ class:'stack schedule-preview','aria-live':'polite' });
        const preview = action('Preview guardian audience',async()=>{
          const result = await post('/notices/preview',{ source_event_id:row.id });
          const allowed = result.counts.eligible ?? 0;
          detail.replaceChildren(el('h4',{},'Guardian preview · Portal'),
            el('p',{},result.message),
            el('dl',{ class:'schedule-counts' },Object.entries({ eligible:allowed,...result.counts })
              .map(([key,count])=>el('div',{},el('dt',{},reasons[key]),el('dd',{},count)))),
            allowed ? action('Queue guardian notice',async()=>{
              await post('/notices/send',{ source_event_id:row.id,preview_id:result.id });
              await load();
              notice('Guardian notice queued. Consent is checked again at delivery.');
            },'primary') : muted('There are no eligible guardians to notify.'));
          detail.querySelector('h4').setAttribute('tabindex','-1');
          detail.querySelector('h4').focus();
        });
        return el('article',{ class:'schedule-notice-card' },el('div',{ class:'phase-line' },
          el('h3',{},kind(row)),state(row.delivery_status ?? 'Ready to preview')),
          muted(row.term+' · Version '+row.number+' · '+date(row.created_at)),
          row.delivery_status ? muted(row.delivered+' delivered · '+row.skipped+' skipped') : preview,detail);
      });
      const more = data.next_cursor && action('Load more notices',()=>load(data.next_cursor));
      if (cursor) {
        queue.querySelector('[data-more]')?.remove();
        queue.append(...entries);
      } else queue.replaceChildren(...(entries.length ? entries : [empty('Schedule notices appear after a publication or a valid enrollment.')]));
      if (more) queue.append(el('div',{ 'data-more':'' },more));
    };
    await load();
    root.append(panel('Guardian delivery',el('div',{ class:'phase-actions' },action('Refresh delivery status',()=>load())),queue));
    if (has('schedule_guardians.verify')) root.append(panel('Guardian access',linkForm()));
    return root;
  }

  async function sharing() {
    const data = await api('/notices/sharing');
    const root = el('div',{ class:'stack' });
    const entries = data.items.map(link=>{
      const identity = el('div',{},el('strong',{},link.guardian),
        muted(!link.verified ? 'Guardian verification required' : !link.adult ? 'Adult consent unavailable' :
          link.granted ? 'Sharing allowed' : 'Sharing off'));
      const change = link.granted || (link.verified && link.adult) ? action(link.granted ? 'Stop sharing' : 'Allow sharing',async()=>{
        await api('/notices/sharing/'+link.id,{ method:'PUT',data:{ granted:!link.granted,privacy_version:data.privacy_version } });
        root.replaceChildren(...(await sharing()).childNodes);
        notice(link.granted ? 'Timetable sharing turned off.' : 'Timetable sharing allowed.');
        root.querySelector('h2')?.setAttribute('tabindex','-1');
        root.querySelector('h2')?.focus();
      }) : null;
      return el('div',{ class:'schedule-notice-card phase-line' },identity,change);
    });
    root.append(panel('Timetable sharing',
      muted('Sharing lets a verified guardian see your published timetable in their signed-in portal. You can withdraw access at any time.'),
      entries.length ? entries : empty('No guardian accounts are linked to your student record.')));
    return root;
  }

  async function guardian() {
    const { items } = await api('/notices/guardian');
    if (!items.length) return panel('Published schedules',empty('There are no shared schedule notices for this account.'));
    return el('div',{ class:'stack' },items.map(row=>panel(row.student,
      el('div',{ class:'phase-line' },el('strong',{},row.term),state('Version '+row.number)),
      muted(row.message),
      el('details',{},el('summary',{},'View published schedule'),
        el('ol',{ class:'schedule-guardian-meetings' },[...row.meetings]
          .sort((a,b)=>a.weekday-b.weekday || a.start_minute-b.start_minute)
          .map(m=>el('li',{},el('strong',{},m.course),el('span',{},
            [m.section,m.group,weekdays[m.weekday-1]+' '+time(m.start_minute)+'–'+time(m.end_minute),m.room,m.teacher]
              .filter(Boolean).join(' · ')))))))));
  }

  return { 'schedule-notices':staff,'guardian-schedule':guardian,'timetable-sharing':sharing };
}
