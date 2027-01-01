export function enrollmentUI(ui) {
  const { element:el,api,notice,field,select,submitForm,submitButton,panel,empty,action,state,
    appendPages,navigate,versionOptions,date } = ui;

  function detail(row) {
    return [row.student_no,row.campus,row.intake,row.section].filter(Boolean).join(' · ');
  }

  async function student(id) {
    if (!id) return panel('Student record',empty('Choose a student from an enrollment or fee ledger.'));
    const { items } = await api('/students/'+id+'/admissions-record');
    const [first] = items;
    return panel(first.full_name || first.student_no,...items.map(row =>
      el('article',{ class:'finance-activity-row' },
        el('h3',{},row.application_no),empty(detail(row)),
        row.timetable_outcome ? el('p',{},state(row.timetable_outcome), ' ', row.finding) : null,
        action('Open application',() => navigate('applications',row.application_id,true)))));
  }

  async function handoffs() {
    const list = el('div',{ class:'finance-activity' });
    await appendPages(list,'/timetable/enrollment-handoffs',row => {
      const form = el('form',{ class:'finance-form' },
        select('Outcome','outcome',[['clear','No scheduling conflict'],['conflict','Scheduling conflict']]),
        field('Finding','finding',{ minlength:5,maxlength:500,required:'' }),submitButton('Record finding'));
      submitForm(form,async (data,current) => {
        await api('/timetable/enrollment-handoffs/'+row.id+'/findings',{ method:'POST',data,...versionOptions(current,data) });
        await navigate('timetable-handoffs',null,true);
        notice('Timetable finding recorded.');
      });
      return el('article',{ class:'finance-activity-row' },
        el('div',{ class:'entry-heading' },el('h3',{},row.full_name || row.student_no),state(row.outcome ?? 'Awaiting timetable review')),
        empty(detail(row)),row.finding ? el('p',{},row.finding+' · '+date(row.recorded_at)) : null,
        el('details',{},el('summary',{},'Record timetable finding'),form));
    });
    return panel('Enrollment handoffs',list);
  }

  return { student,handoffs };
}
