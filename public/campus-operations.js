const requestTypes = [['electrical','Electrical'],['water','Water'],['equipment','Equipment'],['furniture','Furniture and paint'],
  ['cleaning','Cleaning'],['other','Other']];
const day = value=>new Intl.DateTimeFormat('en-CA',{ timeZone:'Asia/Kolkata' }).format(new Date(value));
const local = value=>new Date(value).toLocaleTimeString('en-GB',{ timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit' });
const offsetISO = value=>value+(value.length===16?':00':'')+'+05:30';
const localInput = value=>day(value)+'T'+local(value);
const dateQ = values=>new URLSearchParams(values);

export function campusOperationsUI({ element:el,api,notice,has,field,select,action,submitForm,submitButton,panel,empty,state,date }) {
  const text = (value,cls='muted')=>el('p',{ class:cls },value);
  const buttons=(...children)=>el('div',{ class:'phase-actions' },children);
  const outline=(...children)=>el('div',{ class:'phase-fields' },children);
  const values=form=>Object.fromEntries(new FormData(form));
  const request=(path,data,version)=>api(path,{ method:'POST',data,version });
  const manager=()=>has('bookings.approve') || has('service_requests.assign');
  const linkDownload=(name,path)=>el('a',{ class:'button',href:'/api/v1'+path,download:'' },name);

  async function workspace(render) {
    const { items }=await api('/campus-operations/campuses');
    if (!items.length) return panel('Campus Desk',empty('There are no campuses available to your account.'));
    const first=items.find(i=>i.name==='Main Campus') ?? items[0];
    const control=select('Campus','campus',items.map(c=>[c.id,c.name]),first.id);
    const frame=el('div',{ class:'stack' });
    let token=0;
    const load=async id=>{
      const n=++token;
      frame.setAttribute('aria-busy','true');
      try { const result=await render(id); if (n===token) frame.replaceChildren(result); }
      catch(error) { if (n===token) frame.replaceChildren(panel('Unable to load Campus Desk',text(error.message),action('Retry',()=>load(id)))); }
      finally { if (n===token) frame.removeAttribute('aria-busy'); }
    };
    control.querySelector('select').addEventListener('change',e=>void load(e.target.value));
    await load(first.id);
    return el('div',{ class:'stack' },el('div',{ class:'phase-workspace-picker' },control),frame);
  }

  function slotCalendar(result) {
    const startOfDay=Date.parse(result.day_starts_at);
    const hours=[0,3,6,9,12,15,18,21];
    const hourLabel=hour=>String(hour).padStart(2,'0')+':00';
    const rows=result.items.map(room=>el('tr',{},el('th',{ scope:'row' },room.name,
      el('small',{},room.capacity+' seats · '+(room.approval_required?'Approval required':'Direct confirmation'))),
    ...hours.map(hour=>{
      const from=startOfDay+hour*3600000;
      const until=from+3*3600000;
      const active=room.blocks.filter(b=>Date.parse(b.starts_at)<until && Date.parse(b.ends_at)>from);
      return el('td',{},active.map(b=>el('span',{ class:'phase-room-block','data-source':b.source },
        local(b.starts_at)+'–'+local(b.ends_at)+' · '+b.source)));
    })));
    return el('div',{ class:'phase-table-scroll',tabindex:0,role:'region','aria-label':'Room availability by time' },
      el('table',{ class:'phase-table phase-week phase-booking-calendar' },
        el('thead',{},el('tr',{},['Room',...hours.map(hourLabel)].map(v=>el('th',{ scope:'col' },v)))),
        el('tbody',{},rows)));
  }
  async function bookingScreen(campus) {
    const root=el('div',{ class:'stack' });
    const availability=el('div',{ class:'stack' });
    const current=el('div',{ class:'stack' });
    const form=el('form',{ class:'phase-inline' },
      field('Calendar date','date',{ type:'date',value:day(Date.now()),required:'' }),
      field('Minimum seats','attendees',{ type:'number',min:1,max:9999,value:1,required:'' }),
      field('Required equipment','equipment',{ placeholder:'projector, display',maxlength:400 }),submitButton('Find rooms'));
    const booking=el('div',{ class:'stack' });
    const message=el('div',{ class:'phase-feedback','aria-live':'polite' });
    const roomDetail=el('div',{ class:'stack' });
    const results=async()=>{
      const result=await api('/room-bookings/availability?'+dateQ({ campus_id:campus,...values(form) }));
      availability.replaceChildren(
        text('Times are in IST. Confirmed and pending bookings include a '+result.cleaning_minutes+'-minute cleaning buffer.'),
        result.items.length ? slotCalendar(result) : empty('No bookable room has that capacity and equipment.'));
      if (!result.items.length) { booking.replaceChildren(); return; }
      const date=form.elements.date.value;
      const startTime=date+'T14:00';
      const endTime=date+'T15:00';
      const b=el('form',{ class:'stack' },
        outline(select('Room','room_id',result.items.map(r=>[r.id,r.name+' · '+r.capacity+' seats']),result.items[0].id),
          field('Starts at, including setup','starts_at',{ type:'datetime-local',value:startTime,required:'' }),
          field('Ends at','ends_at',{ type:'datetime-local',value:endTime,required:'' }),
          field('Attendees','attendees',{ type:'number',min:1,max:10000,required:'',value:form.elements.attendees.value }),
          field('Equipment','equipment',{ maxlength:400,value:form.elements.equipment.value })),
        el('label',{},'Purpose',el('textarea',{ name:'purpose',minlength:5,maxlength:200,required:'',rows:2 })),
        submitButton('Request booking'));
      submitForm(b,async()=>{
        message.replaceChildren();
        const data=values(b);
        try {
          const row=await request('/room-bookings',{ ...data,attendees:Number(data.attendees),starts_at:offsetISO(data.starts_at),
            ends_at:offsetISO(data.ends_at),equipment:data.equipment.split(',').map(s=>s.trim()).filter(Boolean) });
          b.elements.purpose.value='';
          await results();
          await bookings();
          message.replaceChildren(text(row.status==='confirmed'?'Room booking confirmed.':'Booking sent for approval.','phase-good'));
        } catch(error) {
          const alternatives=error.fields?.alternatives ?? [];
          message.replaceChildren(el('p',{},error.message),alternatives.length && el('ul',{},alternatives.map(option=>
            el('li',{},action(option.room+' · '+local(option.starts_at)+'–'+local(option.ends_at),()=>{
              b.elements.starts_at.value=localInput(option.starts_at);
              b.elements.ends_at.value=localInput(option.ends_at);
              if ([...b.elements.room_id.options].some(item=>item.value===option.room_id)) b.elements.room_id.value=option.room_id;
              b.elements.room_id.focus();
            })))));
        }
      });
      booking.replaceChildren(panel('Book a room',text('Smallest matching room · '+result.items[0].name),b,message));
    };
    submitForm(form,results);
    const bookings=async()=>{
      const { items }=await api('/room-bookings?campus_id='+campus);
      current.replaceChildren(items.length ? el('div',{ class:'phase-list' },items.map(row=>el('article',{ class:'phase-list-item' },
        el('div',{ class:'phase-line' },el('strong',{},row.room),state(row.status)),text(row.purpose+' · '+date(row.starts_at)),
        row.risk_cause && text(row.risk_cause,'phase-alert'),action('Open booking',()=>open(row.id))))) : empty('No bookings to show.'));
    };
    const open=async id=>{
      const row=await api('/room-bookings/'+id);
      const run=async(actionName,payload={})=>{
        await request('/room-bookings/'+id+'/actions',{ action:actionName,...payload },row.version);
        await bookings(); await results(); await open(id); notice('Booking updated.');
      };
      const own=row.requester_id===root.dataset.actorId;
      roomDetail.replaceChildren(panel(row.room,el('div',{ class:'phase-line' },state(row.status),text(row.purpose)),
        text(date(row.starts_at)+' to '+date(row.ends_at)+' · '+row.attendees+' attendees'),
        row.risk_cause && text(row.risk_cause,'phase-alert'),
        row.replacement && text('Proposed replacement · '+row.replacement.room+' · '+date(row.replacement.starts_at)+
          (row.replacement.agreed_at?' · Requester agreed':'')),
        buttons(row.status==='pending' && has('bookings.approve') && action('Approve booking',()=>run('approve'),'primary'),
          row.status==='pending' && has('bookings.approve') && action('Decline',()=>run('decline')),
          ['pending','confirmed','at_risk'].includes(row.status) && (own||manager()) && action('Cancel booking',()=>run('cancel')),
          row.status==='at_risk' && row.replacement && !row.replacement.agreed_at && own && action('Agree to replacement',()=>run('agree'),'primary'),
          row.replacement?.agreed_at && has('bookings.approve') && action('Confirm replacement',()=>run('confirm_replacement'),'primary')),
        row.status==='at_risk' && has('bookings.approve') && row.alternatives.map(option=>
          action('Propose '+option.room+' · '+local(option.starts_at),()=>run('propose_replacement',{
            room_id:option.room_id,starts_at:option.starts_at,ends_at:option.ends_at
          }))),
        el('details',{},el('summary',{},'Booking history'),el('ol',{},row.history.map(e=>
          el('li',{},e.action.replaceAll('_',' ')+' · '+date(e.occurred_at)))))));
    };
    const mapped=await api('/campus-operations/'+campus+'/rooms');
    const who=await api('/me');
    root.dataset.actorId=who.id ?? who.user?.id ?? '';
    root.append(panel('Room calendar',form,availability),booking,
      el('div',{ class:'phase-split' },panel(manager()?'Campus bookings':'My bookings',current),roomDetail),
      panel('Campus room map',el('div',{ class:'phase-room-map' },mapped.items.map(r=>el('article',{},
        el('strong',{},r.name),text(r.location||'Campus location to be added'),text(r.capacity+' seats'+(r.equipment.length?' · '+r.equipment.join(', '):'')))))),
      manager() && buttons(linkDownload('Export room utilization','/campus-operations/'+campus+'/export/bookings')));
    await results();
    await bookings();
    return root;
  }

  function stateTimeline(row) {
    const steps=['received','assigned','in_progress','resolved'];
    const current=row.status==='closed'?'resolved':row.status==='waiting'?'assigned':row.status==='reopened'?'received':row.status;
    const index=steps.indexOf(current);
    return el('ol',{ class:'phase-timeline','aria-label':'Request progress' },steps.map((step,i)=>
      el('li',{ 'aria-current':i===index?'step':null,'data-done':String(i<=index) },['Received','Assigned','In progress','Solved'][i])));
  }

  async function serviceScreen(campus) {
    const roomData=await api('/campus-operations/'+campus+'/rooms');
    const roomChoices=roomData.items.map(r=>[r.id,r.name+(r.location?' · '+r.location:'')]);
    const root=el('div',{ class:'stack' });
    const wizard=el('section',{ class:'panel phase-wizard','aria-label':'Report a campus issue' });
    const tickets=el('div',{ class:'phase-list' });
    const detail=el('div',{ class:'stack' });
    const formState={ room_id:roomChoices[0]?.[0] ?? '',category:'equipment',description:'',photo:null };
    let screen=0;
    let created=null;
    let technicians=[];
    let uploadError=null;
    const headings=['Choose a place','Describe the problem','Add a photo'];
    const showStep=()=>{
      const stepLabel=el('h2',{ tabindex:-1 },headings[screen]);
      const form=el('form',{ class:'stack' });
      const feedback=el('div',{ class:'phase-feedback','aria-live':'polite' });
      const safety=el('div',{ role:'status' });
      const previous=action('Back',()=>{
        if (screen===1) {
          formState.category=form.elements.category.value;
          formState.description=form.elements.description.value;
        }
        screen--; showStep();
      });
      if (screen===0) {
        if (!roomChoices.length) { wizard.replaceChildren(stepLabel,empty('No rooms are available to report.')); return; }
        form.append(select('Location','room_id',roomChoices,formState.room_id),submitButton('Continue'));
        submitForm(form,async()=>{ formState.room_id=form.elements.room_id.value; screen++; showStep(); });
      }
      if (screen===1) {
        form.append(select('Category','category',requestTypes,formState.category),
          el('label',{},'Description',el('textarea',{ name:'description',minlength:10,maxlength:2000,required:'',rows:4 },formState.description)),
          safety,feedback,buttons(previous,submitButton('Continue')));
        const checkSafety=()=>{
          const critical=/\b(?:sparks?|sparking|smoke|gas|water near wiring)\b/i.test(form.elements.description.value);
          safety.replaceChildren(critical && text(roomData.emergency_contact ? 'Critical report · '+roomData.emergency_contact :
            'Critical report · Contact campus security directly.','phase-alert'));
        };
        form.elements.description.addEventListener('input',checkSafety);
        checkSafety();
        submitForm(form,async()=>{
          formState.category=form.elements.category.value;
          formState.description=form.elements.description.value;
          const { items }=await api('/service-requests/duplicates?'+dateQ({ room_id:formState.room_id,category:formState.category }));
          if (items.length && feedback.dataset.category!==formState.category) {
            feedback.dataset.category=formState.category;
            feedback.replaceChildren(text('There are open reports for this location and category.'),
              ...items.map(row=>action('Follow '+row.status+' report · '+date(row.created_at),async()=>{
                await request('/service-requests/'+row.id+'/follow',{});
                await loadRequests(); await open(row.id); notice('You are following the existing report.');
              })),action('Report a separate issue',()=>{ screen++; showStep(); }));
            return;
          }
          screen++; showStep();
        });
      }
      if (screen===2) {
        const photo=field('Optional JPEG or PNG photo','photo',{ type:'file',accept:'image/jpeg,image/png' });
        photo.querySelector('input').addEventListener('change',e=>{
          formState.photo=e.target.files[0] ?? null;
          feedback.replaceChildren();
        });
        const submit = async skip=>{
          if (formState.photo && !skip && (formState.photo.size<24 || formState.photo.size>10*1024*1024 ||
            !['image/jpeg','image/png'].includes(formState.photo.type))) {
            feedback.replaceChildren(text('Choose a complete JPEG or PNG photo up to 10 MB.','phase-alert')); return;
          }
          if (!created) created=await request('/service-requests',{ room_id:formState.room_id,category:formState.category,description:formState.description });
          if (formState.photo && !skip) {
            try { await api('/service-requests/'+created.id+'/photo',{ method:'POST',bytes:formState.photo }); }
            catch(error) {
              uploadError=error.message;
              feedback.replaceChildren(text('Request received. '+uploadError,'phase-alert'));
              await loadRequests(); await open(created.id);
              return;
            }
          }
          await loadRequests(); await open(created.id);
          const row=created;
          wizard.replaceChildren(el('h2',{},'Request received'),stateTimeline(row),
            row.priority==='critical' && text('Critical · '+(row.emergency_contact||'Contact campus security directly.'),'phase-alert'),
            action('Report another issue',()=>{
              formState.description=''; formState.photo=null; screen=0; created=null; uploadError=null; showStep();
            }));
        };
        form.append(text('Photo upload is optional. You can send the report without a photo.'),
          photo,formState.photo && text('Selected · '+formState.photo.name),feedback,
          buttons(!created && previous,submitButton('Submit request'),action(created?'Finish without photo':'Skip photo and submit',()=>submit(true))));
        submitForm(form,()=>submit(false));
      }
      wizard.replaceChildren(el('div',{ class:'phase-line' },stepLabel,el('p',{ class:'muted' },'Step '+(screen+1)+' of 3')),form);
      if (wizard.isConnected) stepLabel.focus();
    };
    const loadRequests=async()=>{
      const data=await api('/service-requests?campus_id='+campus);
      technicians=data.technicians;
      tickets.replaceChildren(data.items.length ? data.items.map(row=>el('article',{ class:'phase-list-item' },
        el('div',{ class:'phase-line' },el('strong',{},row.room+' · '+row.category),state(row.priority),state(row.status)),
        row.escalated_at && text('Target overdue','phase-alert'),text('Resolution by '+date(row.resolution_due_at)),
        action('Open service request',()=>open(row.id)))) : empty('No service requests yet.'));
    };
    const open=async id=>{
      const row=await api('/service-requests/'+id);
      const run=async(actionName,payload={})=>{
        await request('/service-requests/'+id+'/actions',{ action:actionName,...payload },row.version);
        await loadRequests(); await open(id); notice('Request updated.');
      };
      const noteFormat=(label,actionName)=> {
        const f=el('form',{ class:'phase-inline' },field('Note','reason',{ minlength:5,maxlength:500,required:'' }),submitButton(label));
        submitForm(f,()=>run(actionName,values(f)));
        return f;
      };
      const editable=has('service_requests.assign') && !['resolved','closed'].includes(row.status);
      const assign=editable && technicians.length>0 && el('form',{ class:'phase-inline' },
        select('Technician','technician_id',technicians.map(t=>[t.id,t.name]),row.technician_id ?? technicians[0].id),submitButton('Assign technician'));
      if (assign) submitForm(assign,()=>run('assign',values(assign)));
      const change=editable && el('form',{ class:'stack' },
        outline(select('Priority','priority',['critical','high','normal','low'].map(p=>[p,p]),row.priority),
          field('Reason for change','reason',{ minlength:5,maxlength:500,required:'' })),submitButton('Update priority'));
      if (change) submitForm(change,()=>run('prioritize',values(change)));
      detail.replaceChildren(panel(row.room+' · '+row.category,
        el('div',{ class:'phase-line' },state(row.priority),state(row.status)),stateTimeline(row),row.description && text(row.description),
        row.priority==='critical' && text('Emergency contact · '+(row.emergency_contact||'Campus security'),'phase-alert'),
        row.escalated_at && text('Target overdue since '+date(row.escalated_at),'phase-alert'),
        text('First response by '+date(row.response_due_at)+' · Resolution by '+date(row.resolution_due_at)),
        row.technician && text('Assigned to '+row.technician),
        row.photo_status==='ready' ? el('a',{ href:'/api/v1/service-requests/'+id+'/photo' },'Download photo') :
          row.photo_status && text('Photo '+row.photo_status),assign,change,
        editable && el('details',{},el('summary',{},'Update progress'),noteFormat('Waiting for staff','waiting'),
          noteFormat('Start work','in_progress'),noteFormat('Resolve request','resolved')),
        row.owner && row.status==='resolved' && buttons(action('Confirm resolution',()=>run('confirm')),noteFormat('Reopen request','reopened')),
        el('details',{ open:'' },el('summary',{},'Request history'),
          el('ol',{},row.history.map(e=>el('li',{},e.action.replaceAll('_',' ')+' · '+date(e.occurred_at),e.note&&text(e.note)))))));
    };
    showStep();
    await loadRequests();
    root.append(el('div',{ class:'phase-split' },wizard,panel('Service requests',tickets)),detail,
      has('service_requests.assign') && buttons(linkDownload('Export open requests','/campus-operations/'+campus+'/export/requests'),
        linkDownload('Export recurring equipment issues','/campus-operations/'+campus+'/export/equipment')),
      has('bookings.approve') && settingsPanel(campus));
    return root;
  }

  function settingsPanel(campus) {
    const shell=el('details',{ class:'panel' },el('summary',{},'Campus operations settings'));
    const load=async()=>{
      const data=await api('/campus-operations/'+campus+'/settings');
      const form=el('form',{ class:'stack' },
        outline(field('Cleaning minutes','cleaning_minutes',{ type:'number',min:0,max:120,value:data.cleaning_minutes,required:'' }),
          field('Direct confirmation capacity','direct_capacity',{ type:'number',min:1,max:1000,value:data.direct_capacity,required:'' }),
          field('Emergency contact','emergency_contact',{ value:data.emergency_contact,minlength:5,maxlength:120,required:'' }),
          field('Working start, minutes after midnight','working_start',{ type:'number',min:0,max:1439,value:data.working_start,required:'' }),
          field('Working end, minutes after midnight','working_end',{ type:'number',min:1,max:1440,value:data.working_end,required:'' }),
          field('Critical terms, comma separated','critical_terms',{ value:data.critical_terms.join(', '),required:'' })),
        ...Object.entries(data.targets).map(([name,minutes])=>outline(
          field(name+' first response, minutes',name+'_first',{ type:'number',min:1,max:14400,value:minutes[0],required:'' }),
          field(name+' resolution, minutes',name+'_last',{ type:'number',min:1,max:28800,value:minutes[1],required:'' }))),
        submitButton('Save settings'));
      submitForm(form,async()=>{
        const dataForm=values(form);
        const payload=Object.fromEntries(['cleaning_minutes','direct_capacity','working_start','working_end'].map(key=>[key,Number(dataForm[key])]));
        await api('/campus-operations/'+campus+'/settings',{ method:'PUT',version:data.version || undefined,data:{
          ...payload,emergency_contact:dataForm.emergency_contact,critical_terms:dataForm.critical_terms.split(',').map(value=>value.trim()).filter(Boolean),
          targets:Object.fromEntries(Object.keys(data.targets).map(key=>[key,[Number(dataForm[key+'_first']),Number(dataForm[key+'_last'])]]))
        } });
        await load(); notice('Campus operations settings saved.');
      });
      shell.querySelector('form')?.remove();
      shell.append(form);
    };
    shell.addEventListener('toggle',()=>{ if (shell.open) void load().catch(error=>notice(error.message,true)); });
    return shell;
  }
  return { 'room-bookings':()=>workspace(bookingScreen),'service-requests':()=>workspace(serviceScreen) };
}
