import { campusScene, icon } from './workspace-visuals.js';

export const boardStages = {
  new:'New',documents:'Documents',review:'Review',offered:'Offered',enrolled:'Enrolled',closed:'Closed'
};

const exportPurposes = ['Admissions operations','Management review','Compliance review'];
const compact = fields => Object.fromEntries(Object.entries(fields).filter(([,value]) => value!==''));
const days = value => value+' '+(value===1 ? 'day' : 'days');

export function admissionsBoardUI(ui) {
  const { api,element:el,field,select,submitForm,submitButton,panel,action,notice,empty,state,entry,
    has,navigate,table,download,when,details,appendPages,loadApprovals } = ui;

  function exportForm(path,filename,button,data=() => ({})) {
    const form = el('form',{ class:'compact-form' },
      select('Export purpose','purpose',exportPurposes.map(item => [item,item])),submitButton(button));
    submitForm(form,async fields => {
      download(await api(path,{ method:'POST',data:{ ...data(),...fields } }),filename);
      notice('CSV downloaded.');
    });
    return form;
  }

  function followUp(row,workspace,onRefresh) {
    if (!workspace.owners) return null;
    const ops = el('div',{ class:'controls' });
    const form = el('form',{},select('Admissions owner','owner_id',
      [['','Unassigned'],...workspace.owners.map(person => [person.id,person.name])],row.assigned_to ?? ''),
    submitButton('Save assignment'));
    form.querySelector('select').required = false;
    submitForm(form,async ({ owner_id }) => {
      await api('/applications/'+row.id+'/assignment',{ method:'PATCH',version:row.version,data:{ owner_id:owner_id || null } });
      await onRefresh();
      notice('Assignment saved.');
    });
    ops.append(details('Assign',form));
    if (workspace.can_remind) ops.append(action('Remind',async () => {
      await api('/applications/'+row.id+'/reminders',{ method:'POST',version:row.version,data:{} });
      await onRefresh();
      notice('Reminder posted on the applicant’s status page.');
    }));
    return ops;
  }

  function card(row,reload) {
    const title = row.full_name ?? row.application_no;
    const operations = el('div',{ class:'stack' });
    const manage = (row.can_assign || row.can_remind) && action('Assign or remind',async () => {
      const workspace = await api('/applications/'+row.id+'/workspace');
      const controls = followUp(row,workspace,reload);
      operations.replaceChildren(controls ?? empty('Assignment and reminders are no longer available. Refresh the board.'));
      operations.querySelector('summary,button')?.focus();
    });
    return el('article',{ class:'entry board-card' },
      el('div',{ class:'entry-heading' },el('h3',{},title),state(row.status)),
      el('p',{ class:'muted' },[row.full_name && row.application_no,row.campus,row.intake].filter(Boolean).join(' · ')),
      el('p',{},days(row.waiting_days)+' in stage · '+(row.owner ?? 'Unassigned')),
      el('p',{},row.final_reason ?? row.next_action),
      el('div',{ class:'controls' },action('Open application',() => navigate('applications',row.id,true)),manage),
      operations);
  }

  async function board(initial={}) {
    const directory = await api('/applications/board-owners');
    const content = el('div',{ class:'stack',role:'region','aria-label':'Application stages' });
    const filter = el('form',{ class:'compact-form' },
      select('Stage','stage',[['','All stages'],...Object.entries(boardStages)],initial.stage ?? ''),
      select('Owner','owner',[['','All owners'],['me','Assigned to me'],['unassigned','Unassigned'],
        ...directory.items.map(item => [item.id,item.name])],initial.owner ?? ''),
      field('Waiting more than (days)','waiting_days_gt',{ type:'number',min:0,max:9999,step:1,value:initial.waiting_days_gt }),
      field('Name or application number','q',{ minlength:2,maxlength:120,value:initial.q }),submitButton('Filter board'));
    for (const select of filter.querySelectorAll('select')) select.required=false;
    let applied = { ...initial };
    const render = async filters => {
      const wanted = filters.stage ? [filters.stage] : Object.keys(boardStages);
      const layout = el('div',{ class:'admissions-board','data-single':wanted.length===1 ? 'true' : 'false',
        tabindex:wanted.length===1 ? null : '0',role:'group','aria-label':'Admissions board columns' });
      content.replaceChildren(layout);
      content.setAttribute('aria-busy','true');
      try {
        await Promise.all(wanted.map(async stage => {
          const column = panel(boardStages[stage],empty('Loading applications…'));
          column.dataset.stage = stage;
          const list = el('div');
          layout.append(column);
          const load = async () => {
            column.replaceChildren(el('h2',{},boardStages[stage]),list);
            list.replaceChildren();
            const params = new URLSearchParams({ ...filters,stage });
            try {
              await appendPages(list,'/applications?'+params,row => card(row,load));
              if (!list.querySelector('article')) list.replaceChildren(empty('No applications in this stage.'));
            } catch (error) {
              list.replaceChildren(empty(error.message),action('Retry '+boardStages[stage],load));
            }
          };
          await load();
        }));
      } finally {
        content.removeAttribute('aria-busy');
      }
    };
    const reset = action('Clear board filters',async () => {
      for (const input of filter.querySelectorAll('input,select')) input.value='';
      applied = initial.intake ? { intake:initial.intake } : {};
      await render(applied);
    });
    filter.append(reset);
    submitForm(filter,async data => {
      applied = { ...compact(data),...(initial.intake ? { intake:initial.intake } : {}) };
      await render(applied);
    });
    await render(applied);
    const filters = panel('Admissions board',initial.intake ? el('div',{ class:'controls' },
        empty('Showing applications for the selected intake.'),
        action('Show all intakes',() => navigate('applications',null,true))) : null,filter,
        has('admissions.export') ? exportForm('/exports/applications','admissions-applications.csv','Download applications CSV',() => applied) : null);
    filters.classList.add('board-filters');
    return el('div',{ class:'stack' },filters,content);
  }

  async function overview() {
    const pipeline = await api('/overview/pipeline');
    const registrar = has('admissions.read');
    const nonempty = pipeline.items.length>0;
    const pipelineTable = panel('Admissions pipeline',
      nonempty ? table(['Campus and department','Programme and intake','Enquiries',...Object.values(boardStages)],
        pipeline.items.map(row => [row.campus+' · '+row.department,row.programme+' · '+row.intake,row.enquiries,
          ...Object.keys(boardStages).map(stage => registrar && row[stage]
            ? action(String(row[stage]),() => navigate('applications',{ intake:row.intake_id,stage },true))
            : String(row[stage]))])) : empty('Ask your administrator to set up a programme and intake to start tracking admissions.'),
      pipeline.truncated ? empty('Showing the first 100 intakes in your scope.') : null,
      has('admissions.export') ? exportForm('/exports/admissions-funnel','admissions-funnel.csv','Download stage counts CSV') : null);

    const asOf = pipeline.items.reduce((last,row) => row.as_of>last ? row.as_of : last,'');
    const status = panel('Office data',
      el('div',{ class:'office-updated' },icon('history'),el('div',{},
        el('strong',{},'Admissions last updated'),
        asOf ? el('time',{ datetime:asOf },when(asOf)) : el('span',{},'No pipeline data yet.'))),
      registrar ? empty('Accounts, timetable and Campus Desk data are unavailable here. No previous update is recorded.') : null);
    status.classList.add('office-status');
    const keys = ['enquiries',...Object.keys(boardStages)];
    const totals = Object.fromEntries(keys.map(key => [key,pipeline.items.reduce((sum,row) => sum + row[key],0)]));
    const active = totals.new + totals.documents + totals.review + totals.offered;
    const totalApplications = active + totals.enrolled + totals.closed;
    const number = new Intl.NumberFormat('en-IN');

    const boardLink = registrar ? action('Open admissions board',() => navigate('applications',null,true),'primary') : null;
    boardLink?.append(icon('arrow-right'));
    const hero = el('section',{ class:'dashboard-hero' },
      el('div',{ class:'dashboard-hero-copy' },el('h2',{},'Admissions at a glance'),
        el('p',{},'Track intake activity, review application stages and follow up on stalled work.'),boardLink),
      campusScene());
    const metrics = el('dl',{ class:'metric-grid','aria-label':pipeline.truncated ? 'Totals for the first 100 intakes' : 'Admissions totals' },
      [
        ['Enquiries',totals.enquiries,'enquiries','enquiries'],
        ['Active applications',active,'applications','documents'],
        ['Offer stage',totals.offered,'approvals','offered'],
        ['Enrolled',totals.enrolled,'admissions','enrolled']
      ].map(([label,count,glyph,tone]) => el('div',{ class:'metric','data-stage':tone },
        el('dt',{},label),el('dd',{},number.format(count)),el('span',{ class:'metric-icon','aria-hidden':'true' },icon(glyph)))));
    const stages = panel('Application stages',
      el('p',{ class:'muted' },number.format(totalApplications)+' applications across '+number.format(pipeline.items.length)+
        (pipeline.truncated ? ' displayed intakes' : pipeline.items.length===1 ? ' intake' : ' intakes')),
      el('dl',{ class:'stage-tiles' },Object.entries(boardStages).map(([key,label]) =>
        el('div',{ 'data-stage':key },el('dt',{},label),el('dd',{},number.format(totals[key])),
          el('progress',{ max:totalApplications || 1,value:totals[key],'aria-hidden':'true' })))));
    stages.classList.add('stage-panel');
    const stalled = panel('Stalled work',empty('Loading stalled work…'));
    const approvals = panel('Pending approvals',empty('Loading approvals…'));
    const dashboard = el('div',{ class:'stack admissions-overview' },hero,metrics,
      el('div',{ class:'overview-pulse' },stages,status),pipelineTable,
      el('div',{ class:registrar ? 'overview-pulse' : 'stack' },stalled,registrar ? approvals : null));
    const controls = el('form',{ class:'compact-form' },
      field('Waiting more than (days)','waiting_days_gt',{ type:'number',min:0,max:9999,value:2,required:'' }),
      submitButton('Filter stalled work'));
    const results = el('div',{ role:'region','aria-label':'Stalled work results' });
    const load = async value => {
      results.setAttribute('aria-busy','true');
      try {
        const { items } = await api('/overview/stalled?waiting_days_gt='+value);
        results.replaceChildren(items.length ? table(['Record','Age','Office','Owner','Next action',''],
          items.map(row => [row.title,days(row.waiting_days),'Admissions',row.owner ?? 'Unassigned',row.next_action,
            action('Open '+row.title,() => navigate('applications',row.id,true))])) : empty('No stalled work matches this age.'));
      } catch (error) {
        results.replaceChildren(empty('Stalled work is unavailable. '+error.message));
      } finally {
        results.removeAttribute('aria-busy');
      }
    };
    submitForm(controls,({ waiting_days_gt }) => load(waiting_days_gt));
    stalled.replaceChildren(el('h2',{},'Stalled work'),controls,results);
    void load('2');
    if (registrar) void loadApprovals('overview').then(panel => approvals.replaceWith(panel),error =>
      approvals.replaceChildren(el('h2',{},'Pending approvals'),empty('Approval data is unavailable. '+error.message)));
    return dashboard;
  }

  return { board,overview,followUp,exportForm };
}
