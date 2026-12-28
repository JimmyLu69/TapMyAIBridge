import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { defaults, services } from './local.mjs';

const loopback = '127.0.0.1';

function localAddress(host) {
  if (host === loopback) return true;
  if (!isIPv4(host)) return false;
  const [a,b] = host.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127 &&
    Object.values(networkInterfaces()).flat().some(entry => entry.address === host);
}

export async function diagnose(config) {
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
  const say = (en,zh) => /^zh(?:[-_.]|$)/i.test(locale) ? zh : en;
  let names;
  try { names = services(config.TAPMYAI_SERVICES); }
  catch {
    console.log(say('Check TAPMYAI_SERVICES and run install again.', '请检查 TAPMYAI_SERVICES 并重新运行 install。'));
    return false;
  }

  const host = config.STRATA_BRIDGE_HOST;
  const checks = [];
  function check(name, kind, address, setting, fallback, path) {
    const port = config[setting] ?? fallback;
    const validPort = ['number','string'].includes(typeof port) && /^\d{1,5}$/.test(port) && +port >= 1 && +port <= 65535;
    const title = kind === 'Strata Desktop' ? say('Desktop','桌面端') : kind;
    const label = name + ' / ' + title + (validPort ? ' (' + Number(port) + ')' : '');
    const fail = message => ({ok:false, text:label + ' — ' + say('Failed. ', '失败。') + message});
    const pass = message => ({ok:true, text:label + ' — ' + message});
    async function probe() {
      if (!localAddress(address) || (address !== loopback && address !== host)) {
        return fail(say('Check Tailscale and ', '请检查 Tailscale 和 ') +
          (kind === 'Bridge' ? 'STRATA_BRIDGE_HOST' : 'STRATA_API_HOST'));
      }
      if (!validPort) {
        return fail(say('Check port setting ', '请检查端口配置 ') + setting);
      }
      const target = address + ':' + Number(port);
      const response = await fetch('http://' + target + path, {
        redirect:'error', credentials:'omit', signal:AbortSignal.timeout(3000),
        ...(kind === 'Strata Desktop' ? {headers:{'x-strata-client':'stratachat-bridge','x-strata-window':'stratachat-bridge'}} : {})
      });
      const status = response.status;
      if (kind === 'Bridge') {
        const expected = name === 'strata' ? 'bad-key' : 'bad-local-key';
        const code = (await response.json().catch(() => null))?.code;
        if (status === 401 && code === expected) {
          return pass(say('Authentication required as expected.', '已按预期要求认证。'));
        }
        if (name === 'strata' && status === 503 && ['key-unreadable','no-key'].includes(code)) {
          return fail(say('Check STRATA_HOME and create an API key in Strata.',
            '请检查 STRATA_HOME 并在 Strata 中创建 API 密钥。'));
        }
        return fail(say('Unexpected response. Check the Bridge port and run install again.',
          '响应异常。请检查 Bridge 端口并重新运行 install。'));
      }
      if (kind === 'API' && [401,403].includes(status)) {
        await response.body?.cancel();
        const key = name === 'strata' ? say('the Strata API key','Strata API 密钥') : name + '.upstream-key';
        return pass(say('Authentication required. Models unverified. Check ', '需要认证，未验证模型列表。请检查 ') + key);
      }
      if (status === 200) {
        const body = await response.json().catch(() => null);
        if (kind === 'Strata Desktop') {
          if (typeof body?.available === 'boolean' || Array.isArray(body?.instances)) {
            return pass(say('Desktop responded.', '桌面端已响应。'));
          }
        } else if (Array.isArray(body?.data)) {
          return pass(body.data.length ? say('Models listed: ', '模型数量：') + body.data.length :
            say('No models listed. Install or load a model.', '模型列表为空。请安装或加载模型。'));
        }
      } else await response.body?.cancel();
      return fail('HTTP ' + status + say('. Check ', '。请检查 ') + setting + say(' and endpoint ', ' 和接口 ') + path);
    }
    checks.push(probe().catch(() => fail(kind === 'Bridge'
      ? say('Check Tailscale and restart Bridge.', '请检查 Tailscale 并重启 Bridge。')
      : say('Start the service and check ', '请启动服务并检查 ') + setting)));
  }

  for (const name of names) {
    const strata = name === 'strata';
    check(name,'Bridge',host,'STRATA_BRIDGE_PORT',47835,(strata ? '' : '/local/' + name) + '/bridge/health');
    if (strata) {
      check(name,'Strata Desktop',loopback,'STRATA_PORT',47831,'/api/native');
      check(name,'API',config.STRATA_API_HOST ?? loopback,'STRATA_API_PORT',47832,'/v1/models');
    } else {
      check(name,'API',loopback,'TAPMYAI_' + name.toUpperCase() + '_PORT',defaults[name],'/v1/models');
    }
  }
  const results = await Promise.all(checks);
  for (const result of results) console.log(result.text);
  return results.every(result => result.ok);
}
