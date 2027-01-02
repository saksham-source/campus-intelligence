const weekdays = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const time = minutes => String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
const toMinutes = text => Number(text.slice(0,2))*60+Number(text.slice(3,5));
const duration = m => time(m.start_minute)+'–'+time(m.end_minute);
const groupLabel = m => [m.section,m.group].filter(Boolean).join(' / ');
const params = values => new URLSearchParams(Object.entries(values).filter(([,value])=>value!==undefined && value!==null));
const post = (api,path,data,version) => api(path,{ method:'POST',data,version });
const reviewLink = id=>'/?timetable='+id+'#timetable-studio';

export function academicsUI({ element:el,api,notice,has,field,select,action,submitForm,submitButton,panel,empty,state,date,openScreen }) {
  const buttons = (...items) => el('div',{ class:'phase-actions' },items);
  const grid = (...items) => el('div',{ class:'phase-fields' },items);
  const text = (message,className='muted')=>el('p',{ class:className },message);
  const formValue = form=>Object.fromEntries(new FormData(form));
  const role = { edit:()=>has('timetable.draft'),approve:()=>has('timetable.approve'),manage:()=>has('assignments.manage') };
  const exercise = (metric,value,caption)=>el('div',{ class:'phase-metric' },
    el('span',{},metric),el('strong',{},String(value)),caption && el('small',{},caption));
  function download(path,label,filename=label) {
    return action(label,async()=>{
      const file = await api(path);
      const url = URL.createObjectURL(file);
      const link = el('a',{ href:url,download:'' });
      const ext = path.includes('format=pdf')?'pdf':path.includes('format=ics')?'ics':'csv';
      link.download = filename.toLowerCase().replaceAll(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')+'.'+ext;
      document.body.append(link); link.click(); link.remove();
      window.setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }
  function showError(error,area) {
    const fields = error.fields ?? {};
    area.replaceChildren(...[el('p',{},fields.total_hours!==undefined
      ? `${error.message} ${fields.total_hours} hours requested · ${fields.limit_hours} hours approved.` : error.message),
    ...(fields.conflicts ?? []).map(f=>el('p',{},f.message)),
    ...(fields.blockers ?? []).map(f=>el('p',{},
      [f.course ?? f.room_kind ?? f.code, f.required_hours===undefined ? '' : `${f.required_hours} h required, ${f.available_hours} h available`,
        f.students===undefined ? '' : `${f.students} students · largest room seats ${f.largest_room}`,
        f.blocking_meetings?.length ? `${f.blocking_meetings.length} blocking meetings` : '',
        (f.options ?? []).join(' · ')].filter(Boolean).join(' — '))),
    fields.cells && text('Reload the version to review the current cells before trying again.')].filter(Boolean));
  }
  async function workspace(path,render,prefer) {
    const { items } = await api(path);
    if (!items.length) return panel('No academic workspaces',empty('Set up a term and course offerings for your department.'));
    const initial = items.find(i=>i.term_id===prefer?.term_id && i.department_id===prefer.department_id)
      ?? items.find(i=>i.term.includes('teaching')) ?? items[0];
    const control = select('Term and department','term',items.map((item,i)=>[String(i),item.term+' · '+item.department+' · '+item.campus]),
      String(items.indexOf(initial)));
    const body = el('div',{ class:'stack' });
    const selectBox = control.querySelector('select');
    let request=0;
    const load = async item=>{
      const current=++request;
      body.setAttribute('aria-busy','true');
      try {
        const content=await render(item,params({ term_id:item.term_id,department_id:item.department_id }));
        if (current===request) body.replaceChildren(content);
      } catch (error) {
        if (current===request) body.replaceChildren(panel('Unable to load workspace',text(error.message),action('Retry',()=>load(item))));
      } finally {
        if (current===request) body.removeAttribute('aria-busy');
      }
    };
    selectBox.addEventListener('change',()=>void load(items[Number(selectBox.value)]));
    await load(initial);
    return el('div',{ class:'stack' },el('div',{ class:'phase-workspace-picker' },control),body);
  }
  function loadRows(rows,candidates=new Map()) {
    const list = el('div',{ class:'phase-load-list' });
    function card(row) {
      const candidate = candidates.get(row.teacher_id);
      const max = Math.max(row.limit_hours,row.total_hours,1);
      const marker = Math.round(row.limit_hours/max*100);
      const bar = el('div',{ class:'phase-meter','data-overload':String(row.overload) },
        el('meter',{ min:0,max,value:row.total_hours,'aria-label':row.name+' total workload' }),
        el('span',{ 'aria-hidden':'true',class:'phase-meter-marker','data-limit':marker }));
      return el('article',{ class:'phase-load','data-candidate':candidate ? String(candidate.valid) : null },
        el('div',{ class:'phase-line' },el('h3',{},row.name),
          el('strong',{},row.total_hours+' / '+row.limit_hours+' h'),row.overload && state('overload'),
          row.excepted && state('approved exception'),!row.active && state('inactive')),
        bar,
        el('dl',{ class:'phase-load-stat' },
          [['Teaching',row.teaching_hours],['Duties',row.other_duties_hours],['Remaining',row.remaining_hours]].map(([name,value])=>
            el('div',{},el('dt',{},name),el('dd',{},value+' h')))),
        candidate && el('p',{ class:'phase-candidate' },`${candidate.before_hours} → ${candidate.after_hours} h with this course · ${candidate.valid?'Within approved hours':'Over approved hours'}`),
        row.unavailable?.length ? el('details',{},el('summary',{},'Availability'),
          el('ul',{},row.unavailable.map(r=>el('li',{},weekdays[r.weekday-1]+' '+duration(r)+' · '+r.absence_category)))) : null);
    }
    function appendBatch(offset) {
      list.append(...rows.slice(offset,offset+16).map(card));
      if (offset+16<rows.length) requestAnimationFrame(()=>{
        if (list.isConnected) appendBatch(offset+16);
      });
    }
    appendBatch(0);
    return list;
  }
  async function workload(item,query) {
    let selected = '';
    let qualifiedOnly=false;
    const root = el('div',{ class:'stack' });
    const feedback = el('div',{ class:'phase-feedback','aria-live':'polite' });
    let source;
    const candidates=new Map();
    const load = async()=>{
      source=await api('/workload?'+query+'&include_candidates=false');
      candidates.clear();
      draw();
    };
    function draw() {
      const open = source.offerings.filter(o=>!o.assigned_teacher_id);
      const offering = source.offerings.find(o=>o.id===selected);
      const teachers = qualifiedOnly && offering ?
        source.teachers.filter(t=>t.active && t.qualified_courses.includes(offering.course_id)) : source.teachers;
      const course = select('Course or group','course',[['','All courses'],...source.offerings.map(o=>[o.id,o.course+' · '+groupLabel(o)])],selected);
      course.querySelector('select').required=false;
      course.querySelector('select').addEventListener('change',event=>{ selected=event.target.value; draw(); root.querySelector('[name=course]').focus(); });
      const filter=el('input',{ type:'checkbox',checked:qualifiedOnly?'':null });
      filter.addEventListener('change',()=>{ qualifiedOnly=filter.checked; draw(); root.querySelector('#workload-qualified')?.focus(); });
      filter.id='workload-qualified';
      const active=source.teachers.filter(t=>t.active).map(t=>t.total_hours);
      filter.disabled=!offering;
      const results=offering && el('div',{ class:'stack','aria-live':'polite' });
      const comparison = offering ? results :
        panel('Open courses',open.length ? el('ul',{ class:'phase-quick-list' },open.map(o=>el('li',{},action(o.course+' · '+groupLabel(o),()=>{
          selected=o.id; draw(); root.querySelector('[name=course]')?.focus();
        })))) : empty('All courses in this department and term have been assigned.'));
      const exception = panel('Exceptions and requests',
        source.exceptions.length ? source.exceptions.map(row=>el('article',{ class:'phase-list-item' },
          el('div',{ class:'phase-line' },el('strong',{},row.teacher+' · '+row.course),state(row.status==='approved' && row.ends_on<source.as_of?'expired':row.status)),
          text(row.starts_on+' to '+row.ends_on+' · '+row.reason),
          row.status==='pending' && has('workload.approve') && buttons(...['approved','declined'].map(decision=>action(decision==='approved'?'Approve exception':'Decline exception',
            async()=>{ await post(api,'/workload/exceptions/'+row.id+'/review',{ decision }); await load(); notice('Exception '+decision+'.'); }))))) : empty('No workload exceptions.'),
        source.requests.map(row=>el('article',{ class:'phase-list-item' },el('strong',{},row.teacher+' · '+row.category.replaceAll('_',' ')),
          text(row.reason),row.status==='open' && action('Mark reviewed',async()=>{ await post(api,'/workload/requests/'+row.id+'/review',{}); await load(); }))));
      const bars=el('div',{ class:'stack' });
      const drawBars=items=>bars.replaceChildren(teachers.length ?
        loadRows(teachers,new Map(items.map(c=>[c.teacher_id,c]))) : empty('No teachers match this filter.'));
      drawBars(candidates.get(selected) ?? []);
      if (offering) {
        const showCandidates=items=>{
          drawBars(items);
          results.replaceChildren(candidateActions({ ...offering,candidates:items },source.offerings,load,feedback));
        };
        const loadCandidates=async()=>{
          results.replaceChildren(panel(offering.course,el('p',{ role:'status',class:'muted' },'Loading qualified teachers…')));
          const board = source;
          try {
            const { items }=await api('/workload/offerings/'+offering.id+'/candidates?'+params({ date:board.as_of }));
            if (source!==board) return;
            candidates.set(offering.id,items);
            if (root.contains(results)) showCandidates(items);
          } catch (error) {
            if (root.contains(results)) results.replaceChildren(panel(offering.course,text(error.message),action('Retry',loadCandidates)));
          }
        };
        if (candidates.has(offering.id)) showCandidates(candidates.get(offering.id));
        else void loadCandidates();
      }
      root.replaceChildren(el('div',{ class:'phase-metrics' },
        exercise('Teaching staff',active.length),exercise('Open allocations',open.length),
        exercise('Highest load',active.length?Math.max(...active)+' h':'—'),exercise('Lowest load',active.length?Math.min(...active)+' h':'—')),
      el('div',{ class:'phase-toolbar' },course,el('label',{ class:'phase-checkbox' },filter,'Qualified only'),download('/workload/export?'+query,'Allocation CSV')),
      feedback,el('div',{ class:'phase-split' },panel('Weekly load',bars),comparison),
      exception,policyControls(item,query,source.teachers,feedback));
    }
    await load();
    return root;
  }
  function candidateActions(offering,offerings,refresh,feedback) {
    if (!offering.candidates.length) {
      return panel(offering.course,text('No active teacher has an approved qualification for '+groupLabel(offering)+'.'),
        el('ul',{},offering.fallback.map(label=>el('li',{},label))));
    }
    const remaining = offerings.filter(o=>o.id!==offering.id && !o.assigned_teacher_id);
    const candidates = table(['Teacher','Current','With course','Approved limit'],offering.candidates.map(c=>[
      c.name+(c.familiar?' · familiar':''),c.before_hours+' h',c.valid ? c.after_hours+' h' :
        el('span',{ class:'phase-conflict-label' },c.after_hours+' h · over limit'),c.limit_hours+' h']),
    { 'aria-label':'Qualified teacher workload' });
    const form = el('form',{ class:'stack' },
      select('Teacher','teacher_id',offering.candidates.map(c=>[c.teacher_id,c.name]),
        offering.candidates.find(c=>c.valid)?.teacher_id ?? offering.candidates[0].teacher_id),
      remaining.length ? el('details',{},el('summary',{},'Include more open offerings'),
        remaining.map(o=>el('label',{ class:'phase-checkbox' },el('input',{ type:'checkbox',name:'offerings',value:o.id }),o.course+' · '+groupLabel(o)))) : null);
    const payload = ()=>({ teacher_id:form.elements.teacher_id.value,offering_ids:[offering.id,...new FormData(form).getAll('offerings')] });
    const results = el('div',{ class:'phase-feedback','aria-live':'polite' });
    const exception = el('details',{},el('summary',{},'Request exception'));
    const ef = el('form',{ class:'stack' },
      grid(field('Start date','starts_on',{ type:'date',required:'' }),field('End date','ends_on',{ type:'date',required:'' }),
        field('Approved total hours requested','approved_hours',{ type:'number',min:1,max:80,step:.25,required:'' })),
      el('label',{},'Reason',el('textarea',{ name:'reason',minlength:5,maxlength:500,required:'' })),submitButton('Send exception request'));
    exception.append(ef);
    submitForm(ef,async()=>{
      const data=formValue(ef);
      await post(api,'/workload/exceptions',{ ...data,offering_id:offering.id,teacher_id:form.elements.teacher_id.value,approved_hours:Number(data.approved_hours) });
      await refresh();
      notice('Exception sent for review.');
    });
    form.append(buttons(action('Propose',async()=>{
      try {
        const data=await post(api,'/workload/proposals',payload());
        results.replaceChildren(text(`${data.name} would reach ${data.total_hours} of ${data.limit_hours} approved hours.`,'phase-good'));
      } catch(error) { showError(error,results); }
    }),submitButton(offering.assigned_teacher_id?'Save assignment':'Assign')));
    submitForm(form,async()=>{
      try {
        const data=await post(api,'/workload/assignments',payload());
        await refresh();
        feedback.replaceChildren(text(`${data.teacher.name} now has ${data.teacher.total_hours} of ${data.teacher.limit_hours} approved hours.`,'phase-good'));
      } catch(error) { showError(error,results); }
    });
    return panel(offering.course,text(groupLabel(offering)+' · '+offering.weekly_hours+' h per week · '+offering.students+' students'),
      offering.assigned_teacher && text('Assigned to '+offering.assigned_teacher),candidates,form,results,exception);
  }
  function policyControls(item,query,teachers,feedback) {
    const block=el('details',{ class:'panel' },el('summary',{},'Workload policies'));
    const load=async()=>{
      const { items }=await api('/workload/policies?'+query);
      block.querySelector('.phase-policy-body')?.remove();
      const change = role.manage() && el('form',{ class:'stack' },
        select('Policy','teacher_id',[['lab','Lab hour credit'],...teachers.map(t=>[t.teacher_id,'Weekly limit · '+t.name])],'lab'),
        grid(field('Value in hours or lab percentage','value',{ type:'number',step:.25,min:.25,max:500,required:'' }),
          field('Effective date','effective_on',{ type:'date',required:'' })),
        field('Reason','reason',{ minlength:5,maxlength:500,required:'' }),submitButton('Propose policy'));
      if (change) submitForm(change,async()=>{
        const { teacher_id,value,...rest }=formValue(change);
        const data=teacher_id==='lab' ? { ...rest,lab_hour_percent:Number(value) } : { ...rest,teacher_id,weekly_limit_hours:Number(value) };
        await post(api,'/workload/policies/'+item.term_id+'/'+item.department_id,data);
        await load(); notice('Policy sent for approval.');
      });
      block.append(el('div',{ class:'phase-policy-body stack' },items.map(row=>el('article',{ class:'phase-list-item' },
        el('strong',{},row.teacher ? row.teacher+' · '+row.limit_minutes/60+' h' : 'Lab hour credit · '+row.lab_hour_percent+'%'),
        text(row.effective_on+' · '+row.reason),state(row.approved_at?'approved':'pending'),
        !row.approved_at && has('policies.approve') && action('Approve policy',async()=>{
          try { await post(api,'/workload/policies/'+row.id+'/approve',{}); await load(); }
          catch(error) { showError(error,feedback); }
        }))),change));
    };
    block.addEventListener('toggle',()=>{ if (block.open) void load().catch(error=>showError(error,feedback)); });
    return block;
  }
  async function dashboard(item,query) {
    const data=await api('/workload/summary?'+query);
    const feedback=el('div',{ class:'phase-feedback','aria-live':'polite' });
    const planning=el('form',{ class:'stack' },
      field('Expected students','students',{ type:'number',min:1,max:10000,required:'' }),
      field('Students per lab group','capacity',{ type:'number',min:1,max:10000,required:'' }),submitButton('Estimate lab groups'));
    const estimate=el('p',{ role:'status' });
    submitForm(planning,async()=>{
      const { students,capacity }=formValue(planning);
      estimate.textContent=Math.ceil(Number(students)/Number(capacity))+' lab groups needed for '+students+' expected students.';
    });
    return el('div',{ class:'stack' },el('div',{ class:'phase-metrics' },
      exercise('Active teachers',data.active_teachers),exercise('Course coverage',data.assigned+' / '+(data.assigned+data.open)),
      exercise('Over limit',data.overloaded),exercise('Scheduling findings',data.findings)),
    el('div',{ class:'phase-split' },
      panel('Published room utilization',table(['Room','Occupied','Configured'],data.utilization.map(r=>[r.name,r.occupied_hours+' h',r.available_hours+' h']))),
      panel('Next-term planning',table(['Section','Current students'],data.sections.map(s=>[s.name,String(s.students)])),planning,estimate)),
    has('policies.approve') && policyControls(item,query,[],feedback),feedback);
  }
  function table(headers,rows,attributes={}) {
    return el('div',{ class:'phase-table-scroll',tabindex:0,role:'region','aria-label':attributes['aria-label'] ?? 'Scrollable table' },
      el('table',{ class:'phase-table' },el('thead',{},el('tr',{},headers.map(label=>el('th',{ scope:'col' },label)))),
        el('tbody',{},rows.map(row=>el('tr',{},row.map(value=>el('td',{},value)))))));
  }
  function timetableGrid(data,area,pick,{ printOnly=false }={}) {
    const filtered = { section:'',teacher:'',room:'',conflicts:false };
    const related = new Set((data.findings ?? []).flatMap(f=>f.meeting_ids));
    const filterFor = (name,label,meetings,key,display)=>{
      const values=new Map(meetings.map(m=>[m[key],m[display]]).filter(([id])=>id));
      const control=select(label,name,[['','All '+label.toLowerCase()+'s'],...[...values].sort((a,b)=>a[1].localeCompare(b[1]))],'');
      const input=control.querySelector('select');
      input.required=false;
      input.addEventListener('change',()=>{ filtered[name]=input.value; draw(); });
      return control;
    };
    const filter = el('input',{ type:'checkbox' });
    filter.addEventListener('change',()=>{ filtered.conflicts=filter.checked; draw(); });
    const filters = el('div',{ class:'phase-toolbar' },filterFor('section','Section',data.meetings,'section_id','section'),
      filterFor('teacher','Teacher',data.meetings,'teacher_id','teacher'),filterFor('room','Room',data.meetings,'room_id','room'),
      el('label',{ class:'phase-checkbox' },filter,'Conflicts only'));
    const dayList = [...new Set(data.slots.map(s=>s.weekday))].sort((a,b)=>a-b);
    const starts = [...new Set(data.slots.map(s=>s.start_minute))].sort((a,b)=>a-b);
    const cellKey = (day,start)=>day+':'+start;
    const slots = new Map(data.slots.map(s=>[cellKey(s.weekday,s.start_minute),s]));
    const timetable=el('div',{ class:'phase-calendar' });
    const count=el('p',{ class:'phase-result-count muted phase-no-print',role:'status' });
    function meetingCard(m,outside=false) {
      const conflict=related.has(m.id);
      const card=el(pick?'button':'div',{ type:pick?'button':null,class:'phase-meeting','data-conflict':String(conflict),
        'data-meeting-id':m.id,'aria-pressed':pick?'false':null },
        el('strong',{},m.course),el('span',{},[outside && weekdays[m.weekday-1],groupLabel(m),duration(m)].filter(Boolean).join(' · ')),
        el('span',{},m.teacher+' · '+m.room),
        conflict && el('span',{ class:'phase-conflict-label' },el('span',{ 'aria-hidden':'true' },'⚠ '),'Conflict'),
        m.locked && el('span',{},'Locked'));
      if (pick) card.addEventListener('click',()=>{
        timetable.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed','false');
        card.setAttribute('aria-pressed','true');
        pick(m,card);
      });
      return card;
    }
    function draw() {
      const matches=data.meetings.filter(m=>(!filtered.section||m.section_id===filtered.section)
        && (!filtered.teacher||m.teacher_id===filtered.teacher) && (!filtered.room||m.room_id===filtered.room)
        && (!filtered.conflicts||related.has(m.id)));
      const cells=Map.groupBy(matches,m=>cellKey(m.weekday,m.start_minute));
      const outside=matches.filter(m=>!slots.has(cellKey(m.weekday,m.start_minute)));
      const body = starts.map(start=> el('tr',{},
        el('th',{ scope:'row' },time(start)),
        dayList.map(day=>{
          const key=cellKey(day,start);
          return el('td',{ 'data-unused':slots.has(key)?null:'true' },slots.has(key) ? cells.get(key)?.map(m=>meetingCard(m)) : null);
        })));
      count.textContent=`${matches.length} of ${data.meetings.length} meetings · ${matches.filter(m=>related.has(m.id)).length} with conflicts`;
      timetable.replaceChildren(...[
        !starts.length && empty('Set up teaching slots to display the timetable.'),
        starts.length>0 && el('div',{ class:'phase-table-scroll',tabindex:printOnly?null:0,role:'region','aria-label':'Weekly timetable' },
          el('table',{ class:'phase-table phase-week' },el('thead',{},el('tr',{},el('th',{ scope:'col' },'Start'),
            dayList.map(day=>el('th',{ scope:'col' },weekdays[day-1])))),el('tbody',{},body))),
        outside.length>0 && el('section',{ class:'phase-off-grid' },el('h3',{},'Outside configured slots'),outside.map(m=>meetingCard(m,true))),
        !matches.length && empty(data.meetings.length ? 'No meetings match the current filters.' :
          data.can_edit ? 'This draft is empty. Generate a timetable to place the term’s course offerings.' : 'There are no meetings in this version.')
      ].filter(Boolean));
    }
    draw();
    return el('div',{ class:'stack phase-print-schedule' },!printOnly && filters,!printOnly && count,timetable,area);
  }
  const cellLabel = m=>m ? [weekdays[m.weekday-1],duration(m),m.room,m.teacher,m.locked && 'Locked'].filter(Boolean).join(' · ') : '';
  function meetingChanges(label,diff,unplaced=[],open=false) {
    const pending = new Set(unplaced.map(m=>m.id));
    return diff.length>0 && el('details',{ open:open?'':null },el('summary',{},label),
      table(['Course','Before','After'],diff.map(({ before,after,id })=>[
        [(after ?? before).course,groupLabel(after ?? before)].filter(Boolean).join(' · '),cellLabel(before) || 'New placement',
        cellLabel(after) || (pending.has(id) ? 'Unplaced' : 'Removed')
      ])));
  }
  function comparison(data,items,baseId,onCompare) {
    const detail=data.comparison;
    const baselines=items.filter(row=>row.id!==data.id);
    const chooser=select('Compare against','compare_to',[['','Default baseline'],
      ...baselines.map(row=>[row.id,`Version ${row.number} · ${row.status}`])],baseId ?? '');
    const input=chooser.querySelector('select');
    input.required=false;
    input.addEventListener('change',()=>onCompare(input.value));
    return panel('Version comparison',el('div',{ class:'phase-line phase-compare-heading' },
      text(detail.base_number===null ? `Version ${data.number} · no baseline` : `Version ${detail.base_number} → Version ${data.number}`),
      baselines.length>0 && chooser),
      el('div',{ class:'phase-metrics' },exercise('Changed meetings',detail.changed+' / '+detail.total),
        exercise('Removed meetings',detail.removed),exercise('Hard findings',data.findings.length)),
      el('div',{ class:'phase-compare-content' },
        detail.diff.length ? meetingChanges('Meeting changes',detail.diff,data.unplaced,true) : empty('No placement changes.'),
        detail.teacher_loads.length>0 && el('section',{ class:'stack' },el('h3',{},'Teacher hours'),
          table(['Teacher','Before','After','Approved limit'],detail.teacher_loads.map(t=>
            [t.name,t.before_hours+' h',t.after_hours+' h',t.limit_hours+' h']),{ 'aria-label':'Teacher workload comparison' }))),
      data.repair_diff && meetingChanges('View changes from repair source',data.repair_diff,data.unplaced));
  }
  function openPrintPreview(data,title) {
    const preview=el('dialog',{ class:'phase-print-copy','aria-label':'Printable timetable' });
    preview.append(el('header',{ class:'phase-print-heading' },el('h2',{},title),
      el('div',{ class:'phase-actions phase-no-print' },
        action('Close print preview',()=>preview.close()),action('Print',()=>window.print(),'primary'))),
      ...(data.starts_on ? [text(`${data.starts_on} to ${data.ends_on} · India Standard Time`)] : []),
      timetableGrid(data,null,null,{ printOnly:true }));
    preview.addEventListener('close',()=>preview.remove(),{ once:true });
    document.body.append(preview);
    preview.showModal();
  }
  function exports(data,path,title) {
    const query=new URLSearchParams(path.split('?')[1]);
    const endpoint=path.split('?')[0];
    const exportPath=values=>endpoint+'?'+new URLSearchParams([...query,...Object.entries(values)]);
    const names=new Map(data.meetings.map(m=>[m.section_id,m.section]));
    return el('div',{ class:'phase-actions phase-no-print' },
      ...[...names].filter(([id])=>id).map(([id,name])=>download(exportPath({ format:'pdf',section_id:id }),name+' PDF',name+'-v'+data.number)),
      data.meetings.length>0 && download(exportPath({ format:'ics' }),'Download ICS','timetable-v'+data.number),
      data.meetings.length>0 && action('Print timetable',()=>openPrintPreview(data,title)));
  }
  async function studio(item,query,preferredId) {
    let active=preferredId ?? null;
    const box=el('div',{ class:'stack' });
    const banner=el('div',{ class:'phase-feedback','aria-live':'polite' });
    let request=0;
    const pending=new Map();
    const load=async(id=active)=>{
      const selectedRequest=++request;
      const { items }=await api('/timetables?'+query);
      if (selectedRequest!==request) return;
      const review=role.approve() && (items.find(r=>r.status==='submitted') ?? items.find(r=>r.status==='approved'));
      active=items.some(r=>r.id===id)?id:(review || items[0])?.id;
      const current=items.find(r=>r.status==='published');
      const create=async()=>{
        const saved=await post(api,'/timetables',{ term_id:item.term_id,department_id:item.department_id });
        await load(saved.id);
      };
      const draft=role.edit() && action('New draft',create);
      const importNotice=el('div',{ class:'phase-feedback','aria-live':'polite' });
      const upload=el('form',{ class:'stack' },
        grid(field('Candidate JSON file','candidate',{ type:'file',accept:'.json,application/json' }),
          el('label',{},'Or paste JSON',el('textarea',{ name:'candidate_text',rows:3,maxlength:384*1024 }))),
        submitButton('Import draft'));
      submitForm(upload,async()=>{
        const [file]=upload.elements.candidate.files;
        const pasted=upload.elements.candidate_text.value.trim();
        try {
          if (file && pasted) throw new Error('Choose a file or paste JSON.');
          if (!(file?.size ?? pasted.length)) throw new Error('Provide JSON containing at least one meeting.');
          if ((file?.size ?? new TextEncoder().encode(pasted).length)>384*1024) {
            throw new Error('Provide JSON smaller than 384 KB.');
          }
          let candidate;
          try { candidate=JSON.parse(file ? await file.text() : pasted); } catch { throw new Error('Enter valid JSON.'); }
          if (!Array.isArray(candidate) || !candidate.length) throw new Error('The JSON must contain an array of meetings.');
          const saved=await post(api,'/timetables',{ term_id:item.term_id,department_id:item.department_id,candidate });
          await load(saved.id);
          notice('Candidate imported. Review the scheduling findings.');
        } catch (error) { showError(error,importNotice); }
      });
      const importDraft=role.edit() && el('details',{ class:'phase-no-print' },
        el('summary',{},'Import candidate'),upload,importNotice);
      if (!active) {
        box.replaceChildren(panel('Set up a timetable',empty('Create a draft, then place the term’s course offerings.'),draft,importDraft));
        return;
      }
      const data=await api('/timetables/'+active);
      if (selectedRequest!==request) return;
      const switcher=select('Version','timetable_version',items.map(r=>[r.id,'Version '+r.number+' · '+r.status]),active);
      switcher.querySelector('select').addEventListener('change',e=>void load(e.target.value).catch(error=>showError(error,banner)));
      const roster=el('div',{ class:'phase-line' },current ?
        action('Open published v'+current.number,()=>load(current.id)) : text('No published schedule'));
      const details=el('div',{ class:'phase-meeting-detail',tabindex:-1 });
      const summary=el('div',{ class:'phase-version-comparison',tabindex:-1 });
      const report=el('div',{ class:'phase-feedback','aria-live':'polite' });
      let compareRequest=0;
      const drawComparison=(comparisonData,baseId)=>{
        summary.replaceChildren(comparison(comparisonData,items,baseId,async compareTo=>{
          const sequence=++compareRequest;
          summary.setAttribute('aria-busy','true');
          try {
            const compared=compareTo ? await api('/timetables/'+data.id+'?'+params({ compare_to:compareTo })) : data;
            if (sequence!==compareRequest) return;
            drawComparison(compared,compareTo);
            summary.querySelector('select')?.focus();
          } catch (error) {
            if (sequence===compareRequest) {
              summary.querySelector('select').value=baseId ?? '';
              showError(error,report);
            }
          } finally {
            if (sequence===compareRequest) summary.removeAttribute('aria-busy');
          }
        }));
      };
      drawComparison(data);
      const reportEditError=error=>{
        showError(error,report);
        if (!error.fields?.cells) return;
        const old=new Map(data.meetings.map(m=>[m.id,m]));
        const rooms=new Map(data.meetings.map(m=>[m.room_id,m.room]));
        const teachers=new Map(data.meetings.map(m=>[m.teacher_id,m.teacher]));
        const fields=['weekday','start_minute','end_minute','room_id','teacher_id','locked'];
        const changed=error.fields.cells.flatMap(m=>{
          const before=old.get(m.id);
          old.delete(m.id);
          if (before && fields.every(key=>before[key]===m[key])) return [];
          return [{ id:m.id,before,after:{ ...m,course:before?.course ?? m.id,
            room:rooms.get(m.room_id),teacher:teachers.get(m.teacher_id) } }];
        });
        for (const before of old.values()) changed.push({ id:before.id,before });
        report.append(meetingChanges('View changes in revision '+error.fields.version,changed),
          action('Reload timetable',()=>load(data.id)));
      };
      const jobStatus=el('div',{ class:'phase-job','aria-live':'polite' });
      const refreshRun=async run=>{
        pending.set(data.id,run);
        let attached=false;
        for (;;) {
          if (attached && !jobStatus.isConnected) return;
          const info=await api('/timetables/runs/'+run);
          const result=info.result;
          jobStatus.replaceChildren(...[el('div',{ class:'phase-line' },state(info.status),el('strong',{},info.progress+' / '+info.total+' placed'),
            role.edit() && ['queued','running'].includes(info.status) && action('Stop',()=>post(api,'/timetables/runs/'+run+'/stop',{}))),
          info.total>0 && el('progress',{ value:info.progress,max:info.total,'aria-label':'Meetings placed' }),
          result && text(`${result.hard_conflicts} conflicts · ${result.unplaced} unplaced · penalty ${result.penalty} · ${result.changed_meetings} changed · ${result.runtime_ms} ms`),
          result?.unplaced_items?.length>0 && el('details',{},el('summary',{},'View unplaced meetings'),
            el('ul',{},result.unplaced_items.map(m=>el('li',{},[m.course,groupLabel(m)].filter(Boolean).join(' · '))))),
          result?.comparison?.length>0 && table(['Solver','Hard conflicts','Unplaced','Penalty','Changed','Runtime'],
            result.comparison.map(r=>[r.engine==='starter'?'Starter search':'Preference solver',String(r.hard_conflicts),String(r.unplaced),
              String(r.penalty),String(r.changed_meetings),r.runtime_ms+' ms'])),
          result?.timetable_id && action('Open solver result',()=>load(result.timetable_id)),
          info.status==='failed' && text('The solver could not finish. Check the timetable inputs and start a new run.'),
          result?.stale_inputs && text('Inputs changed during this run. Recheck the resulting draft.')].filter(Boolean));
          attached=jobStatus.isConnected;
          if (!['queued','running','stopping'].includes(info.status)) { pending.delete(data.id); return; }
          await new Promise(resolve=>setTimeout(resolve,1400));
        }
      };
      const queue=async(path,payload)=>{
        try { const job=await post(api,path,payload,data.version); void refreshRun(job.id).catch(error=>showError(error,report)); }
        catch(error) { reportEditError(error); }
      };
      const selectedForms=el('div',{ class:'stack' });
      if (data.findings.length) {
        const checkboxes=data.findings.map(f=>el('label',{ class:'phase-checkbox phase-finding' },
          el('input',{ type:'checkbox',name:'conflict',value:f.id,checked:'' }),el('span',{},el('strong',{},f.code.replaceAll('_',' ')),el('br'),f.message)));
        const repairForm=el('form',{ class:'stack' },checkboxes);
        if (has('timetable.repair') && ['draft','published'].includes(data.status)) {
          repairForm.append(...[grid(field('Maximum changes','max_changes',{ type:'number',min:1,max:300,value:2,required:'' }),
            el('label',{ class:'phase-checkbox' },el('input',{ type:'checkbox',name:'allow_split_groups',checked:'' }),'Allow split groups')),
          data.repair_suggestions?.length && el('label',{ class:'phase-checkbox' },el('input',{ type:'checkbox',name:'use_suggested_cells',checked:'' }),
            'Use suggested group placements'),
          data.repair_suggestions?.length && el('ul',{},data.repair_suggestions.map(m=>el('li',{},
            groupLabel(m)+' · '+weekdays[m.weekday-1]+' '+duration(m)+' · '+m.room+' · '+m.teacher))),
          submitButton('Repair selected')].filter(Boolean));
          const split=repairForm.elements.allow_split_groups;
          const suggestions=repairForm.elements.use_suggested_cells;
          if (suggestions) split.addEventListener('change',()=>{ suggestions.disabled=!split.checked; });
          submitForm(repairForm,async()=>{
            const form=new FormData(repairForm); const ids=form.getAll('conflict');
            if (!ids.length) { report.replaceChildren(text('Select a finding to repair.')); return; }
            await queue('/timetables/'+data.id+'/repairs',{ conflict_ids:ids,allow_split_groups:form.has('allow_split_groups'),
              max_changes:Number(form.get('max_changes')),use_suggested_cells:form.has('use_suggested_cells') });
          });
        } else {
          for (const input of repairForm.querySelectorAll('input')) input.disabled=true;
        }
        selectedForms.append(panel('Scheduling findings',repairForm));
      }
      const generate=el('form',{ class:'phase-inline phase-no-print' },
        select('Solver','engine',[['preference','Preference solver'],['starter','Starter search']],'preference'),
        submitButton('Generate'),action('Compare solvers',()=>{
          return queue('/timetables/'+data.id+'/generate',{ engine:generate.elements.engine.value,compare:true });
        }));
      submitForm(generate,()=>queue('/timetables/'+data.id+'/generate',{ engine:generate.elements.engine.value }));
      const transition=async name=>{
        try {
          const saved=await post(api,'/timetables/'+data.id+'/'+name,{},data.version);
          await load(saved.id);
          if (name==='publish') {
            notice(`Published version ${saved.number}. ${saved.affected_students} students and ${saved.affected_teachers} teachers affected. Schedule notice prepared.`);
          } else {
            notice(`Version ${saved.number} ${saved.status}. ${saved.hard_conflicts} hard conflicts · ${saved.comparison.changed} of ${saved.comparison.total} meetings changed.`);
            box.querySelector('.phase-version-comparison')?.focus();
          }
        } catch(error) { reportEditError(error); }
      };
      summary.hidden=!['submitted','approved'].includes(data.status) && !data.repair_diff;
      const compareControl=action('Compare versions',()=>{
        summary.hidden=!summary.hidden;
        compareControl.setAttribute('aria-expanded',String(!summary.hidden));
        if (!summary.hidden) summary.focus();
      });
      compareControl.setAttribute('aria-expanded',String(!summary.hidden));
      const toolbar=el('div',{ class:'phase-toolbar' },switcher,roster,draft,
        action('Check timetable',async()=>{
          try { const result=await post(api,'/timetables/'+data.id+'/check',{}); await load(data.id); notice(result.hard_conflicts+' hard conflicts.'); }
          catch(error) { showError(error,report); }
        }),
        compareControl,
        data.can_edit && has('timetable.submit') && action('Submit',()=>transition('submit'),'primary'),
        data.can_approve && action('Approve',()=>transition('approve'),'primary'),
        data.can_publish && action('Publish',()=>transition('publish'),'primary'));
      const handoff=['submitted','approved'].includes(data.status) && el('aside',{ class:'phase-handoff phase-line' },
        state(data.status),el('strong',{},data.status==='submitted'?'Ready for registrar review':'Ready to publish'),
        el('a',{ href:reviewLink(data.id) },'Registrar comparison link'));
      const published=data.status==='published' && el('aside',{ class:'phase-handoff phase-line' },
        state('published'),el('strong',{},'Live timetable'),
        has('schedule_notices.send') && action('Open schedule notices',()=>openScreen('schedule-notices')));
      const showMeeting=async(m,trigger)=>{
        const pick=el('h3',{ tabindex:-1 },m.course+' · '+groupLabel(m));
        const findings=data.findings.filter(f=>f.meeting_ids.includes(m.id));
        details.replaceChildren(pick,text(weekdays[m.weekday-1]+' '+duration(m)+' · '+m.teacher+' · '+m.room),
          findings.length>0 && el('ul',{ class:'phase-meeting-findings' },findings.map(f=>el('li',{},f.message))),
          action('Close details',()=>{
            details.replaceChildren();
            trigger.setAttribute('aria-pressed','false');
            trigger.focus();
          }));
        pick.focus();
        if (!data.can_edit) {
          if (data.status!=='published' || !role.edit()) return;
          const options=await api('/timetables/'+data.id+'/meetings/'+m.id+'/options?kind=substitute');
          if (!pick.isConnected) return;
          const candidates=[['cancel','Cancel this occurrence'],...options.items.map(row=>[
            row.teacher_id,`${row.teacher} · ${row.total_hours} / ${row.limit_hours} h after substitution`
          ])];
          if (!options.items.length) details.append(text('No qualified substitute is available in this cell within the approved workload.'));
          const occurrence=el('form',{ class:'stack' },
            grid(field('Occurrence date','occurs_on',{ type:'date',required:'' }),
              select('Substitute or cancellation','replacement_teacher_id',candidates,'cancel')),
            field('Correction reason','reason',{ minlength:5,maxlength:500,required:'' }),submitButton('Record occurrence correction'));
          details.append(occurrence);
          submitForm(occurrence,async()=>{
            const change=formValue(occurrence);
            await post(api,'/timetables/'+data.id+'/meetings/'+m.id+'/corrections',{
              ...change,replacement_teacher_id:change.replacement_teacher_id==='cancel' ? null : change.replacement_teacher_id
            });
            occurrence.reset();
            notice('Occurrence correction recorded.');
          });
          return;
        }
        details.append(action(m.locked?'Unlock meeting':'Lock meeting',async()=>{
          try { await api('/timetables/'+data.id+'/meetings/'+m.id,{ method:'PATCH',data:{ locked:!m.locked },version:data.version }); await load(data.id); }
          catch(error) { reportEditError(error); }
        }));
        if (m.locked) return;
        const waiting=el('p',{ role:'status',class:'muted' },'Checking alternative cells…');
        details.append(waiting);
        let options;
        try { options=await api('/timetables/'+data.id+'/meetings/'+m.id+'/options'); }
        finally { waiting.remove(); }
        if (!pick.isConnected) return;
        if (!options.items.length) { details.append(text('No conflict-free alternative cells.')); return; }
        const control=select('Alternative cell','alternative',options.items.map((o,i)=>[String(i),
          weekdays[o.weekday-1]+' '+duration(o)+' · '+o.teacher+' · '+o.room]),'0');
        details.append(el('div',{ class:'phase-inline' },control,action('Move meeting',async()=>{
          const selected=options.items[Number(control.querySelector('select').value)];
          const move=Object.fromEntries(['weekday','start_minute','end_minute','teacher_id','room_id'].map(k=>[k,selected[k]]));
          try { await api('/timetables/'+data.id+'/meetings/'+m.id,{ method:'PATCH',data:move,version:data.version }); await load(data.id); notice('Meeting moved.'); }
          catch(error) { reportEditError(error); }
        })));
      };
      const departures=new Set(data.findings.filter(f=>f.code==='TEACHER_INACTIVE').flatMap(f=>f.meeting_ids));
      const affected=data.meetings.filter(m=>departures.has(m.id));
      const coverage=affected.length>0 && panel('Meetings needing a substitute',
        el('ul',{ class:'phase-departures' },affected.map(m=>el('li',{},
          action(m.course+' · '+groupLabel(m),async()=>showMeeting(m,details)),
          text(cellLabel(m))))));
      const unplaced=data.unplaced.length>0 && panel('Unplaced meetings',
        el('ul',{},data.unplaced.map(m=>el('li',{},[m.course,groupLabel(m)].filter(Boolean).join(' · ')))));
      const scheduleTitle=item.term+' · Version '+data.number;
      box.replaceChildren(...[toolbar,handoff,published,importDraft,data.can_edit && generate,report,jobStatus,summary,coverage,unplaced,selectedForms,
        panel('Weekly timetable',timetableGrid(data,details,(m,trigger)=>void showMeeting(m,trigger).catch(error=>showError(error,report))),
          exports(data,'/timetables/'+data.id+'/export?',scheduleTitle))].filter(Boolean));
      const run=pending.get(data.id) ?? data.active_run_id;
      if (run) void refreshRun(run).catch(error=>showError(error,report));
    };
    await load();
    return el('div',{ class:'stack' },banner,box);
  }

  async function drawPersonal(root) {
    const [data,notices]=await Promise.all([api('/timetables/mine'),api('/notices/schedule/mine')]);
    const messagesByVersion=Map.groupBy(notices.items,row=>row.timetable_id);
    const schedule=data.items.length ? data.items.map(item=>panel(item.term+' · Version '+item.number,
      item.groups.length>0 && el('div',{ class:'phase-line' },item.groups.map(name=>state('Group '+name))),
      (messagesByVersion.get(item.id) ?? []).map(row=>el('aside',{ class:'schedule-portal-note' },
        el('strong',{},row.kind==='enrollment' ? 'Enrollment confirmed' : 'Timetable updated'),text(row.message))),
      timetableGrid(item,null,null),exports(item,'/timetables/mine/export?version_id='+item.id,item.term+' · Version '+item.number))) :
      [panel('Published timetable',empty('Your timetable will appear after your department publishes it.'))];
    if (!has('availability.own.manage')) {
      root.replaceChildren(...schedule);
      return;
    }
    const own=await api('/workload/mine');
    if (!own.term) {
      root.replaceChildren(...schedule);
      return;
    }
    const refresh=async noticeText=>{ await drawPersonal(root); notice(noticeText); };
    const request=el('form',{ class:'stack' },select('Report type','category',[['data_error','Workload data error'],['change','Timetable change']],'data_error'),
      el('label',{},'What should be reviewed?',el('textarea',{ name:'reason',minlength:5,maxlength:500,required:'' })),submitButton('Send for review'));
    submitForm(request,async()=>{ await post(api,'/workload/mine/requests',formValue(request)); await refresh('Review request recorded.'); });
    const availability=el('form',{ class:'stack' },
      grid(select('Day','weekday',weekdays.map((d,i)=>[String(i+1),d]),'1'),field('From','start',{ type:'time',required:'' }),
        field('Until','end',{ type:'time',required:'' }),select('Time rule','kind',
          [['leave','Leave'],['teaching','Teaching commitment'],['administrative','Administrative duties'],['other','Other absence'],
            ...[1,2,3,4,5].map(n=>[String(n),'Prefer to avoid · weight '+n])],'leave')),submitButton('Save time rule'));
    submitForm(availability,async()=>{
      const f=formValue(availability);
      const result={ term_id:own.term.id,weekday:Number(f.weekday),start_minute:toMinutes(f.start),end_minute:toMinutes(f.end) };
      await post(api,'/workload/mine/time-rules',{ ...result,...(Number(f.kind)?{ preference_weight:Number(f.kind) }:{ absence_category:f.kind }) });
      await refresh('Time rule saved.');
    });
    root.replaceChildren(...schedule,panel('My workload · '+own.term.name,loadRows([own.workload]),text('Actual teaching this week · '+own.actual_teaching_hours+' h'),
      table(['Course','Section','Group','Weekly hours'],own.assignments.map(a=>[a.course,a.section,a.group ?? '—',a.weekly_hours+' h']))),
    panel('Availability and preferences',own.time_rules.map(rule=>el('div',{ class:'phase-line' },
      text(weekdays[rule.weekday-1]+' '+duration(rule)+' · '+(rule.absence_category ?? 'Preference '+rule.preference_weight)),
      action('Remove time rule',async()=>{ await api('/workload/mine/time-rules/'+rule.id,{ method:'DELETE' }); await refresh('Time rule removed.'); }))),availability),
    panel('Request a review',request,own.requests.map(r=>el('div',{ class:'phase-list-item' },
      el('div',{ class:'phase-line' },el('strong',{},r.category==='change'?'Timetable change':'Workload data error'),state(r.status)),
      text(r.reason),text(date(r.created_at))))));
  }
  async function personal() {
    const root=el('div',{ class:'stack' });
    await drawPersonal(root);
    return root;
  }

  async function timetable(preferredId) {
    const preferred=preferredId && await api('/timetables/'+preferredId);
    const work=await workspace('/timetables/workspaces',(item,query)=>studio(item,query,
      preferred?.term_id===item.term_id && preferred.department_id===item.department_id ? preferred.id : null),preferred);
    if (!role.approve() || preferredId) return work;
    const { items }=await api('/timetables/review-queue');
    if (!items.length) return work;
    return el('div',{ class:'stack' },panel('Registrar review',
      el('ul',{ class:'phase-review-list' },items.map(row=>el('li',{},
        el('a',{ href:reviewLink(row.id) },`${row.term} · Version ${row.number}`),
        text(`${row.department} · ${row.campus}`),state(row.status))))),work);
  }

  return { workload:()=>workspace('/workload/workspaces',workload), 'department-dashboard':()=>workspace('/workload/workspaces',dashboard),
    'timetable-studio':timetable,'my-timetable':personal };
}
