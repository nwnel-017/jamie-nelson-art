import { setTimeout as delay } from 'node:timers/promises';

function required(env, key) {
  const value = env[key]?.trim();
  if (!value || /[\r\n]/.test(value)) throw new Error(`Missing or invalid ${key}.`);
  return value;
}

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Pull request links must use HTTPS without credentials.');
  }
  return url.toString();
}

const escapeHtml = (value) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );

function failureContent(job, prUrl) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job))
    throw new Error('Invalid technical job ID.');
  const message = 'Something went wrong while updating your site. Please contact the developer for help.';
  return {
    subject: 'Something went wrong updating your site',
    text: prUrl ? `${message}\n\nPull request: ${prUrl}` : `${message}\n\nRequest reference: ${job}`,
    html: prUrl
      ? `<p>${message}</p><p><a href="${escapeHtml(prUrl)}">Review the pull request</a></p>`
      : `<p>${message}</p><p>Request reference: ${job}</p>`,
  };
}

function readyContent(prNumber, prUrl) {
  if (!/^[1-9][0-9]*$/.test(prNumber ?? '') || !prUrl)
    throw new Error('Missing or invalid pull request.');
  return {
    subject: `Website changes are ready for approval (PR #${prNumber})`,
    html: `<p>Your site changes are ready for approval.</p><p><a href="${escapeHtml(prUrl)}">Review the pull request</a></p>`,
    text: `Your site changes are ready for approval.\n\nPull request: ${prUrl}`,
  };
}

// Save the entire message so configuration changes cannot alter a delivery retry.
export function createResultEmail(outcome, env, ciConclusion) {
  if (!['ready', 'failure'].includes(outcome)) throw new Error('Invalid email outcome.');
  const prUrl = env.DESIGN_PR_URL ? httpsUrl(env.DESIGN_PR_URL) : undefined;
  const content = outcome === 'ready'
    ? readyContent(env.DESIGN_PR_NUMBER, prUrl)
    : failureContent(required(env, 'DESIGN_JOB_ID'), prUrl);
  if (ciConclusion) {
    const status = { success: 'passed', cancelled: 'canceled', failure: 'failed' };
    const result = `CI result: ${status[ciConclusion] ?? ciConclusion}.`;
    content.text += `\n\n${result}`;
    content.html += `<p>${escapeHtml(result)}</p>`;
  }
  return {
    outcome,
    message: {
      from: required(env, 'RESEND_FROM_EMAIL'),
      to: [required(env, 'ADMIN_EMAIL')],
      ...content,
    },
  };
}

export function sendSavedResultEmail(email, env, request = fetch, wait = delay) {
  const job = required(env, 'DESIGN_JOB_ID');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job))
    throw new Error('Invalid technical job ID.');
  return sendEmail(env, request, `design-result/${job}`, email.message, wait);
}

async function sendEmail(env, request, key, content, wait = delay) {
  const apiKey = required(env, 'RESEND_API_KEY');
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      response = await request('https://api.resend.com/emails', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify(content),
      });
    } catch {
      if (attempt === 2)
        throw new Error('Could not reach the email provider after three attempts.');
      await wait(1000 * 2 ** attempt);
      continue;
    }
    if (response.ok || (response.status !== 429 && response.status < 500) || attempt === 2) break;
    await wait(1000 * 2 ** attempt);
  }
  if (!response.ok) throw new Error(`Resend rejected the email (HTTP ${response.status}).`);
  const result = await response.json();
  if (typeof result.id !== 'string' || !result.id)
    throw new Error('Resend did not return an email ID.');
  return result.id;
}
