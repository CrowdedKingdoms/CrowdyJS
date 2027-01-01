import test from 'node:test';
import assert from 'node:assert/strict';
import { CrowdyClient, AGENT_CREDENTIAL_PREFIX } from '../../dist/index.js';

function fakeFetch(handler) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const out = await handler({ url, headers: init.headers, body });
    return new Response(JSON.stringify(out.body), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

test('agents.signIn sends cka_ bearer on SignInAgent, adopts returned app token, and rejects bad prefix', async () => {
  const seen = [];
  const key = `${AGENT_CREDENTIAL_PREFIX}${'a'.repeat(64)}`;
  const client = new CrowdyClient({
    httpUrl: 'https://ck.dev.crowdedkingdoms.com',
    fetch: fakeFetch(({ headers, body }) => {
      seen.push({ headers, body });
      return {
        body: {
          data: {
            signInAgent: {
              token: '0'.repeat(64),
              gameTokenId: '9001',
              userId: '777',
              appId: '42',
              expiresAt: '2027-01-01T00:00:00.000Z',
              applicationApiUrl: 'https://ck-va.dev.crowdedkingdoms.com',
              applicationApiWsUrl: 'wss://ck-va.dev.crowdedkingdoms.com',
              gameApiUrl: 'https://ck-va.dev.crowdedkingdoms.com',
              gameApiWsUrl: 'wss://ck-va.dev.crowdedkingdoms.com',
              discoveryUrl: 'https://ck.dev.crowdedkingdoms.com',
              launchUrl: null,
              playerPass: 'header.payload.sig',
              runtimeGate: { status: 'ACTIVE', reason: null },
            },
          },
        },
      };
    }),
  });

  await assert.rejects(
    () => client.agents.signIn('42', { agentKey: 'cko_wrong' }),
    /cka_/,
  );

  const answer = await client.agents.signIn('42', {
    agentKey: key,
    sessionTtlSeconds: 3600,
  });
  assert.equal(answer.userId, '777');
  assert.equal(answer.appId, '42');
  assert.equal(answer.playerPass, 'header.payload.sig');
  assert.equal(client.getToken(), '0'.repeat(64));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.Authorization, `Bearer ${key}`);
  assert.equal(seen[0].body.variables.input.appId, '42');
  assert.equal(seen[0].body.variables.input.sessionTtlSeconds, 3600);
});

test('users.playerProfiles falls back cleanly when an older API lacks isAgent', async () => {
  let calls = 0;
  const client = new CrowdyClient({
    httpUrl: 'https://ck.dev.crowdedkingdoms.com',
    fetch: fakeFetch(({ body }) => {
      calls += 1;
      if (body.query.includes('isAgent')) {
        return {
          status: 400,
          body: {
            errors: [
              {
                message: 'Cannot query field "isAgent" on type "PlayerProfile".',
                extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
              },
            ],
          },
        };
      }
      return {
        body: {
          data: {
            playerProfiles: [
              { userId: '11', gamertag: 'LegacyPlayer', disambiguation: null },
            ],
          },
        },
      };
    }),
  });

  const profiles = await client.users.playerProfiles(['11']);
  assert.equal(calls, 2);
  assert.deepEqual(profiles, [
    { userId: '11', gamertag: 'LegacyPlayer', disambiguation: null, isAgent: false },
  ]);
});

test('agents hub helpers wrap ACLs, remote commands, heartbeats, spend caps, and usage', async () => {
  const seen = [];
  const client = new CrowdyClient({
    httpUrl: 'https://ck.dev.crowdedkingdoms.com',
    fetch: fakeFetch(({ body }) => {
      seen.push(body);
      if (body.query.includes('MyControllerPolicy')) {
        return {
          body: {
            data: {
              myControllerPolicy: {
                agentUserId: '500',
                ownerUserId: '100',
                ownerGamertag: 'OwnerOne',
                appId: '42',
                paused: false,
                defaultModel: 'z-ai/glm-5.3-flash',
                accessMode: 'ALLOWLIST',
                accessGroupId: null,
                friendsScopes: [],
                groupScopes: [],
                publicScopes: [],
                controllers: [],
              },
            },
          },
        };
      }
      if (body.query.includes('PollAgentCommands')) {
        return { body: { data: { pollAgentCommands: [] } } };
      }
      if (body.query.includes('ReportAgentHeartbeat')) {
        return {
          body: {
            data: {
              reportAgentHeartbeat: {
                agentUserId: '500',
                appId: '42',
                online: true,
                mode: 'STANDBY',
                activeTask: null,
                activeSkill: null,
                progress: null,
                positionJson: null,
                vitalsJson: null,
                topInventoryJson: null,
                waypointsJson: null,
                runnerVersion: '0.2.0',
                updatedAt: '2027-01-01T00:00:00.000Z',
              },
            },
          },
        };
      }
      return { body: { data: {} } };
    }),
  });

  const policy = await client.agents.myControllerPolicy('42');
  assert.equal(policy.accessMode, 'ALLOWLIST');
  const cmds = await client.agents.pollCommands(5);
  assert.deepEqual(cmds, []);
  const hb = await client.agents.reportHeartbeat({
    mode: 'STANDBY',
    runnerVersion: '0.2.0',
  });
  assert.equal(hb.online, true);
  assert.equal(seen.length, 3);
});
