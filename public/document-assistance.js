const facts = {
  certificate_name:'Name on certificate',issue_date:'Issue date',result:'Result (%)',
  passed:'Class 12 completion',identity_last_four:'Last four identity digits'
};

const failure = {
  invalid:'The reader returned invalid fields. Enter the details manually.',
  unavailable:'The document reader is unavailable. Enter the details manually.',
  provider_unavailable:'The document reader is unavailable. Enter the details manually.',
  daily_budget:'The document reader’s daily budget has been reached. Enter the details manually.',
  page_limit:'This page is too large for the reader. Enter the details manually.',
  unsupported_page:'This file needs manual entry. Use the preview to read the fields.',
  file_unavailable:'The file is unavailable. Try the preview again or request a replacement.'
};

const officialOutcomes = { match:'Match',mismatch:'Mismatch',inconclusive:'Inconclusive',unavailable:'Unavailable' };

export function documentAssistanceUI(ui) {
  const { api,element:el,field,select,submitButton,submitForm,action,notice,empty,details,has,when } = ui;
  function controls(doc,verify) {
    if (doc.kind==='photo') return null;
    const path = '/application-documents/'+doc.id+'/official-checks';
    const result = el('div',{ class:'stack' });
    const reader = el('div',{ class:'stack' });
    const official = el('div',{ class:'stack' });
    const source = details('Document suggestions and official checks',result,reader,official);
    let loaded = false;

    function renderReader(fixtures) {
      if (!has('admissions.ai')) return;
      const found = el('div',{ role:'status',class:'stack' });
      const fixture = fixtures ? select('Reader mode','fixture',[
        ['','Approved reader'],['valid','Synthetic valid suggestions'],['invalid','Synthetic invalid output'],
        ['unavailable','Synthetic reader outage']
      ],'valid') : null;
      if (fixture) fixture.querySelector('select').required=false;
      const form = el('form',{},fixture,submitButton('Read document'));
      submitForm(form,async ({ fixture }) => {
        found.replaceChildren(empty('Reading the document. You can keep typing.'));
        found.setAttribute('aria-busy','true');
        try {
          const response = await api('/ai/read-document',{ method:'POST',
            data:{ document_id:doc.id,page:1,...(fixture && { fixture }) } });
          if (response.mode==='manual') return found.replaceChildren(empty(failure[response.reason] ?? failure.unavailable));
          const picked = Object.entries(response.suggestions);
          const use = action('Use these suggestions',() => {
            for (const [key,fact] of picked) {
              const input = verify.elements.namedItem(key);
              if (input) input.value=String(fact.value);
            }
            verify.suggestionCall = response.call_id;
            found.replaceChildren(empty('Suggestions copied. Compare them with the certificate before verifying.'));
            verify.querySelector('input')?.focus();
          });
          found.replaceChildren(empty('Suggestions from page 1. Compare each field with the certificate.'),
            el('ul',{},picked.map(([key,fact]) => el('li',{},facts[key]+' · '+
              (typeof fact.value==='boolean' ? fact.value ? 'Passed' : 'Did not pass' : fact.value)))),use);
        } catch (error) {
          found.replaceChildren(empty('Enter the details manually. '+error.message));
        } finally {
          found.removeAttribute('aria-busy');
        }
      });
      reader.replaceChildren(form,found);
    }

    function renderOfficial({ items,configured,fixtures }) {
      if (!['mark_sheet','transfer_certificate'].includes(doc.kind)) return;
      const form = el('form',{},
        configured ? field('Issuer certificate reference','certificate_reference',{ minlength:3,maxlength:80 }) : null,
        fixtures ? select('Official verification fixture','fixture',[['','Approved provider'],
          ['success','Synthetic match'],['mismatch','Synthetic mismatch'],['inconclusive','Synthetic inconclusive'],
          ['outage','Synthetic outage']],configured ? '' : 'success') : null,
        submitButton('Check official source'));
      const selection = form.querySelector('select');
      if (selection) selection.required=false;
      submitForm(form,async ({ certificate_reference,fixture }) => {
        const expected = {};
        if (!fixture) {
          const fields = new FormData(verify);
          expected.certificate_name = fields.get('certificate_name')?.trim();
          expected.issue_date = fields.get('issue_date');
          if (!certificate_reference || !expected.certificate_name || !expected.issue_date) {
            throw new Error('Enter the issuer reference, name and issue date before checking the official source.');
          }
          if (doc.kind==='mark_sheet' && fields.get('result')) expected.result=Number(fields.get('result'));
          if (doc.kind==='mark_sheet' && fields.get('passed')) expected.passed=fields.get('passed')==='true';
        }
        const data = fixture ? { fixture } : { certificate_reference,expected };
        const check = await api(path,{ method:'POST',data });
        await load(false);
        notice(check.manual ? 'Continue with manual review. The document decision is still pending.' : 'Official result recorded. Review it before deciding.');
      });
      const cards = items.map(item => el('article',{ class:'entry' },
        el('h4',{},officialOutcomes[item.outcome]),empty([item.provider,item.demo && 'Synthetic result',
          'Approval '+item.approval_ref,item.evidence_ref && 'Evidence '+item.evidence_ref,when(item.checked_at)].filter(Boolean).join(' · ')),
        item.review_outcome ? empty(item.review_outcome==='manual_review' ? 'Manual review recorded.' : 'Staff review recorded.')
          : action(item.outcome==='match' ? 'Acknowledge result' : 'Record manual review',async () => {
            await api(path+'/'+item.id+'/review',{ method:'POST',
              data:{ outcome:item.outcome==='match' ? 'acknowledged' : 'manual_review' } });
            await load(false);
            notice('Staff review recorded. Verify or return the document separately.');
          })));
      official.replaceChildren(el('h4',{},'Official source'),
        configured || fixtures ? form : empty('No approved source is configured. Verify the certificate manually.'),
        ...cards);
    }

    async function load(refreshReader=true) {
      result.replaceChildren(empty('Loading verification options…'));
      try {
        const response = await api(path);
        if (refreshReader) renderReader(response.fixtures);
        renderOfficial(response);
        result.replaceChildren();
        loaded = true;
      } catch (error) {
        result.replaceChildren(empty(error.message),action('Retry verification options',() => load()));
      }
    }
    source.addEventListener('toggle',() => { if (source.open && !loaded) void load(); });
    return source;
  }
  return { controls };
}
