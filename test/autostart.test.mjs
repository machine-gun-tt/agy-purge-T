import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  LAUNCHD_LABEL,
  autostartKind,
  autostartPath,
  collectLaunchdEnv,
  escapeXml,
  launchAgentPath,
  loadLaunchAgent,
  renderLaunchAgentPlist,
  resolveStableNode,
  windowsStartupPath,
} from '../lib/autostart.mjs';

test('escapeXml 转义特殊字符', () => {
  assert.equal(escapeXml('a & b <c> "d" \'e\''), 'a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;');
});

test('resolveStableNode 把 Homebrew Cellar 路径折叠回稳定软链', () => {
  const stable = resolveStableNode(
    '/opt/homebrew/Cellar/node/22.14.0/bin/node',
    (p) => p === '/opt/homebrew/bin/node',
  );
  assert.equal(stable, '/opt/homebrew/bin/node');

  const intel = resolveStableNode(
    '/usr/local/Cellar/node@22/22.14.0/bin/node',
    (p) => p === '/usr/local/bin/node',
  );
  assert.equal(intel, '/usr/local/bin/node');

  // 稳定软链不存在时保留原路径
  const missing = resolveStableNode('/opt/homebrew/Cellar/node/22.14.0/bin/node', () => false);
  assert.equal(missing, '/opt/homebrew/Cellar/node/22.14.0/bin/node');

  // 非 Homebrew 路径保持不变
  assert.equal(resolveStableNode('/usr/bin/node', () => true), '/usr/bin/node');
});

test('autostartPath / autostartKind 按平台解析', () => {
  assert.equal(autostartKind('win32'), 'Startup VBS');
  assert.equal(autostartKind('darwin'), 'LaunchAgent');
  assert.equal(autostartKind('linux'), null);

  assert.equal(
    autostartPath({ platform: 'darwin', home: '/Users/alice' }),
    launchAgentPath('/Users/alice'),
  );
  assert.equal(
    launchAgentPath('/Users/alice'),
    path.join('/Users/alice', 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
  );
  assert.equal(
    autostartPath({ platform: 'win32', env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }, home: 'C:\\Users\\alice' }),
    windowsStartupPath({ APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }, 'C:\\Users\\alice'),
  );
  assert.equal(autostartPath({ platform: 'linux', home: '/home/alice' }), null);
});

test('renderLaunchAgentPlist 生成有效 XML 并包含 KeepAlive.SuccessfulExit=false', () => {
  const xml = renderLaunchAgentPlist({
    nodePath: '/opt/homebrew/bin/node',
    cliPath: '/Users/alice/A & B/bin/agy-purge.mjs',
    logsDir: '/Users/alice/.gemini/antigravity/plugin_data/agy-purge/log',
  });
  assert.match(xml, /<string>com\.agy-purge\.divert<\/string>/);
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(xml, /<string>\/Users\/alice\/A &amp; B\/bin\/agy-purge\.mjs<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(xml, /launchd\.out\.log/);
  assert.match(xml, /launchd\.err\.log/);
});

test('collectLaunchdEnv 只透传白名单内的非空环境变量并写入 plist', () => {
  const env = collectLaunchdEnv({
    AGY_PURGE_DATA: '/Users/alice/custom & data',
    ANTIGRAVITY_INSTALL: '/Applications/Antigravity.app/Contents',
    GEMINI_DIR: '   ',
    UNRELATED_SECRET: 'should-not-leak',
  });
  assert.deepEqual(env, {
    AGY_PURGE_DATA: '/Users/alice/custom & data',
    ANTIGRAVITY_INSTALL: '/Applications/Antigravity.app/Contents',
  });
  const xml = renderLaunchAgentPlist({
    nodePath: '/opt/homebrew/bin/node',
    cliPath: '/Users/alice/bin/agy-purge.mjs',
    logsDir: '/Users/alice/logs',
    envVars: env,
  });
  assert.match(xml, /<key>AGY_PURGE_DATA<\/key>\s*<string>\/Users\/alice\/custom &amp; data<\/string>/);
  assert.match(xml, /<key>ANTIGRAVITY_INSTALL<\/key>\s*<string>\/Applications\/Antigravity\.app\/Contents<\/string>/);
  assert.doesNotMatch(xml, /UNRELATED_SECRET/);
});

test('loadLaunchAgent 等待 bootout 完成并在 bootstrap 瞬态失败后重试成功', () => {
  const events = [];
  let loadedChecks = 0;
  let bootstrapCalls = 0;
  const ok = loadLaunchAgent('/tmp/test.plist', {
    isLoaded: () => {
      loadedChecks += 1;
      // 第 1 次（检查是否已加载）和第 2 次（bootout 后首次轮询）返回 true，第 3 次已卸载
      return loadedChecks <= 2;
    },
    bootout: () => {
      events.push('bootout');
      return true;
    },
    bootstrap: () => {
      bootstrapCalls += 1;
      events.push(`bootstrap#${bootstrapCalls}`);
      return bootstrapCalls >= 2;
    },
    kickstart: () => {
      events.push('kickstart');
      return true;
    },
    sleep: () => {
      events.push('sleep');
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(events, ['bootout', 'sleep', 'bootstrap#1', 'sleep', 'bootstrap#2']);
});

test('loadLaunchAgent 在 bootstrap 连续失败但服务已加载时回退 kickstart', () => {
  const events = [];
  const ok = loadLaunchAgent('/tmp/test.plist', {
    isLoaded: () => true,
    bootout: () => {
      events.push('bootout');
      return false;
    },
    bootstrap: () => {
      events.push('bootstrap');
      return false;
    },
    kickstart: () => {
      events.push('kickstart');
      return true;
    },
    sleep: () => {},
  });
  assert.equal(ok, true);
  assert.equal(events.at(-1), 'kickstart');
});
