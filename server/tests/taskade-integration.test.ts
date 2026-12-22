import assert from 'node:assert/strict';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  createTaskadeTasks,
  formatTaskContent,
  getRowsFromRunOutput,
  listTaskadeFolders,
  listTaskadeProjects,
  listTaskadeWorkspaces,
  TaskadeApiError,
} from '../src/workflow-management/integrations/taskade-api';

interface RecordedRequest {
  method?: string;
  url?: string;
  authorization?: string;
  body: any;
}

type Handler = (req: RecordedRequest, res: ServerResponse) => void;

async function withFixtureServer(handler: Handler, run: (baseUrl: string, requests: RecordedRequest[]) => Promise<void>) {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const recorded = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : undefined,
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

test('collects rows from lists, captured text, crawls and search results', () => {
  const rows = getRowsFromRunOutput({
    scrapeList: { 'List 1': [{ Name: 'Blue mug', Price: '$12' }, { Name: '', Price: '' }] },
    scrapeSchema: { Texts: [{ Heading: 'Spring sale' }] },
    crawl: {
      'Crawl Results': [
        {
          metadata: { title: 'Page A', url: 'https://example.com/a', description: 'About page A', favicon: 'x.ico' },
          html: '<p>Page A</p>',
          markdown: '# Page A',
          text: 'Page A body',
          links: ['https://example.com/b'],
          screenshotVisible: 'https://files.example.com/a.png',
        },
        { metadata: { url: 'https://example.com/broken' }, error: 'Timeout' },
      ],
    },
    search: {
      'Search Results': {
        query: 'mugs',
        resultsCount: 2,
        results: [
          { title: 'Result 1', url: 'https://example.com/r1', description: 'First result', position: 1 },
          {
            searchResult: { query: 'mugs', position: 2, searchTitle: 'Result 2', searchDescription: 'Second result' },
            metadata: { title: 'Page title 2', url: 'https://example.com/r2' },
            html: '<p>Result 2</p>',
            text: 'Result 2 body',
          },
        ],
      },
    },
    markdown: [{ content: '# Not a row' }],
    html: [{ content: '<p>Not a row</p>' }],
  });

  assert.deepEqual(rows, [
    { Name: 'Blue mug', Price: '$12' },
    { Heading: 'Spring sale' },
    { Title: 'Page A', URL: 'https://example.com/a', Description: 'About page A' },
    { Title: 'Result 1', URL: 'https://example.com/r1', Description: 'First result' },
    { Title: 'Result 2', URL: 'https://example.com/r2', Description: 'Second result' },
  ]);
});

test('accepts search results stored without a group name', () => {
  assert.deepEqual(getRowsFromRunOutput({ search: { results: [{ title: 'Only', url: 'https://example.com/o' }] } }), [
    { Title: 'Only', URL: 'https://example.com/o' },
  ]);
  assert.deepEqual(getRowsFromRunOutput({ search: [{ title: 'Direct' }] }), [{ Title: 'Direct' }]);
});

test('keeps captured text that is stored as plain values', () => {
  const rows = getRowsFromRunOutput({ scrapeSchema: { '0': ['Spring sale', '', 42] } });
  assert.deepEqual(rows, [{ Value: 'Spring sale' }, { Value: 42 }]);
  assert.equal(formatTaskContent(rows[0]), 'Spring sale');
});

test('accepts list output stored as an array of lists', () => {
  const rows = getRowsFromRunOutput({ scrapeList: [[{ Name: 'One' }], [{ Name: 'Two' }]] });
  assert.deepEqual(rows, [{ Name: 'One' }, { Name: 'Two' }]);
  assert.deepEqual(getRowsFromRunOutput(null), []);
});

test('formats a row as one line of task text', () => {
  assert.equal(
    formatTaskContent({ Name: 'Blue  mug\nlarge', Price: '$12', Tags: ['kitchen', 'gift'], Empty: '', Meta: { stock: 3 } }),
    'Blue mug large | Price: $12 | Tags: kitchen, gift | Meta: {"stock":3}'
  );
  assert.equal(formatTaskContent({ Name: '', Price: null }), '');
});

test('keeps task text inside the 2,000 character limit', () => {
  const content = formatTaskContent({ Text: 'x'.repeat(5000) });
  assert.equal(content.length, 2000);
  assert.ok(content.endsWith('...'));
});

test('creates a run task and adds the rows below it in batches of 20', async () => {
  let nextId = 0;
  await withFixtureServer((req, res) => {
    const tasks = req.body.tasks.map(() => ({ id: `task-${++nextId}` }));
    sendJson(res, 200, { ok: true, item: tasks });
  }, async (baseUrl, requests) => {
    const rows = Array.from({ length: 45 }, (_, i) => ({ Name: `Row ${i + 1}` }));
    const created = await createTaskadeTasks('fixture-token', 'project-1', 'Products: run of today', rows, { baseUrl, intervalMs: 0 });

    assert.equal(created, 45);
    assert.equal(requests.length, 4);
    for (const request of requests) {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/projects/project-1/tasks/');
      assert.equal(request.authorization, 'Bearer fixture-token');
    }
    assert.deepEqual(requests[0].body, {
      tasks: [{ content: 'Products: run of today', contentType: 'text/plain', placement: 'beforeend' }],
    });
    assert.deepEqual(requests.slice(1).map((request) => request.body.tasks.length), [20, 20, 5]);
    assert.deepEqual(requests[1].body.tasks[0], {
      content: 'Row 1',
      contentType: 'text/plain',
      taskId: 'task-1',
      placement: 'beforeend',
    });
    assert.equal(requests[3].body.tasks[4].content, 'Row 45');
  });
});

test('sends nothing when there are no rows with content', async () => {
  await withFixtureServer((_req, res) => sendJson(res, 500, {}), async (baseUrl, requests) => {
    const created = await createTaskadeTasks('fixture-token', 'project-1', 'Run', [{ Name: '' }], { baseUrl, intervalMs: 0 });
    assert.equal(created, 0);
    assert.equal(requests.length, 0);
  });
});

test('waits and retries when the API answers 429', async () => {
  let calls = 0;
  await withFixtureServer((_req, res) => {
    calls += 1;
    if (calls === 1) {
      sendJson(res, 429, { ok: false, code: 'TOO_MANY_REQUESTS', message: 'Too Many Requests' }, { 'Retry-After': '0' });
      return;
    }
    sendJson(res, 200, { ok: true, items: [{ id: 'ws-1', name: 'Team' }, null] });
  }, async (baseUrl) => {
    const workspaces = await listTaskadeWorkspaces('fixture-token', { baseUrl, intervalMs: 0 });
    assert.deepEqual(workspaces, [{ id: 'ws-1', name: 'Team' }]);
    assert.equal(calls, 2);
  });
});

test('lists the projects of a workspace', async () => {
  await withFixtureServer((_req, res) => {
    sendJson(res, 200, { ok: true, items: [{ id: 'p-1', name: 'Leads' }, { id: 'p-2' }] });
  }, async (baseUrl, requests) => {
    const projects = await listTaskadeProjects('fixture-token', 'ws 1', { baseUrl, intervalMs: 0 });
    assert.deepEqual(projects, [{ id: 'p-1', name: 'Leads' }, { id: 'p-2', name: 'Untitled project' }]);
    assert.equal(requests[0].url, '/folders/ws%201/projects');
  });
});

test('reports the Taskade error message', async () => {
  await withFixtureServer((_req, res) => {
    sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'Invalid token', statusMessage: 'Unauthorized' });
  }, async (baseUrl) => {
    await assert.rejects(
      listTaskadeWorkspaces('bad-token', { baseUrl, intervalMs: 0 }),
      (error: unknown) =>
        error instanceof TaskadeApiError &&
        error.status === 401 &&
        error.message === 'Taskade API error (401): Invalid token'

    );
  });
});

test('spaces every request, across calls that run at the same time', async () => {
  let started = 0;
  let lastArrival = 0;
  let count = 0;
  await withFixtureServer((_req, res) => {
    count += 1;
    lastArrival = Date.now();
    sendJson(res, 200, { ok: true, items: [] });
  }, async (baseUrl) => {
    // Warm up the HTTP client, so that its first-request setup does not count.
    await listTaskadeWorkspaces('fixture-token', { baseUrl, intervalMs: 0 });
    count = 0;
    started = Date.now();
    await Promise.all([
      listTaskadeWorkspaces('fixture-token', { baseUrl, intervalMs: 100 }),
      listTaskadeProjects('fixture-token', 'ws-1', { baseUrl, intervalMs: 100 }),
      listTaskadeWorkspaces('fixture-token', { baseUrl, intervalMs: 100 }),
    ]);
  });

  // The third call waits for two slots of 100 ms.
  assert.equal(count, 3);
  assert.ok(lastArrival - started >= 190, `last request after ${lastArrival - started} ms`);
});

test('lists the folders of every workspace, home folder included', async () => {
  await withFixtureServer((req, res) => {
    if (req.url === '/workspaces') {
      sendJson(res, 200, { ok: true, items: [{ id: 'ws-1', name: 'Team' }, { id: 'ws-2', name: 'Solo' }] });
    } else if (req.url === '/workspaces/ws-1/folders') {
      sendJson(res, 200, { ok: true, items: [{ id: 'ws-1', name: 'Home' }, { id: 'f-1', name: 'Marketing' }] });
    } else {
      sendJson(res, 200, { ok: true, items: [] });
    }
  }, async (baseUrl, requests) => {
    const folders = await listTaskadeFolders('fixture-token', { baseUrl, intervalMs: 0 });
    assert.deepEqual(folders, [
      { id: 'ws-1', name: 'Team / Home' },
      { id: 'f-1', name: 'Team / Marketing' },
      { id: 'ws-2', name: 'Solo' },
    ]);
    assert.deepEqual(requests.map((request) => request.url), ['/workspaces', '/workspaces/ws-1/folders', '/workspaces/ws-2/folders']);
  });
});

test('reports a network failure as a plain error', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));

  await assert.rejects(
    listTaskadeWorkspaces('fixture-token', { baseUrl: `http://127.0.0.1:${port}`, intervalMs: 0 }),
    (error: unknown) =>
      error instanceof Error && !(error instanceof TaskadeApiError) && error.message.startsWith('Taskade request failed:')
  );
});

// taskade.ts loads the Robot and Run models, and the models need the database
// variables to load. Each test stubs every query, so no database is used.
async function loadTaskadeQueue() {
  const defaults: Record<string, string> = { DB_USER: 'test', DB_PASSWORD: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5432', DB_NAME: 'test' };
  for (const [name, value] of Object.entries(defaults)) {
    if (!process.env[name]) process.env[name] = value;
  }
  const queue = await import('../src/workflow-management/integrations/taskade');
  const { default: Robot } = await import('../src/models/Robot');
  const { default: Run } = await import('../src/models/Run');
  const api = await import('../src/workflow-management/integrations/taskade-api');
  for (const runId of Object.keys(queue.taskadeUpdateTasks)) delete queue.taskadeUpdateTasks[runId];
  return { queue, Robot, Run, api };
}

function robotRow(fields: Record<string, unknown>) {
  return { recording_meta: { id: 'robot-1', name: 'Products' }, ...fields } as any;
}

test('queues a run only when the robot has a Taskade token and project, with that project', async (t) => {
  const { queue, Robot } = await loadTaskadeQueue();
  const findOne = t.mock.method(Robot, 'findOne', async () => robotRow({ taskade_access_token: null, taskade_project_id: null }));
  assert.equal(await queue.queueTaskadeUpdate('robot-1', 'run-1'), false);

  findOne.mock.mockImplementation(async () => robotRow({ taskade_access_token: 'token-a', taskade_project_id: null }));
  assert.equal(await queue.queueTaskadeUpdate('robot-1', 'run-2'), false);
  assert.deepEqual(Object.keys(queue.taskadeUpdateTasks), []);

  findOne.mock.mockImplementation(async () => robotRow({ taskade_access_token: 'token-a', taskade_project_id: 'project-a' }));
  assert.equal(await queue.queueTaskadeUpdate('robot-1', 'run-3'), true);
  assert.deepEqual(queue.taskadeUpdateTasks['run-3'], {
    robotId: 'robot-1',
    runId: 'run-3',
    projectId: 'project-a',
    connection: queue.taskadeConnectionVersion('token-a'),
  });
  delete queue.taskadeUpdateTasks['run-3'];
});

test('a full queue refuses a new run and keeps every pending run', async () => {
  const { queue } = await loadTaskadeQueue();
  const task = (runId: string) => ({ robotId: 'robot-1', runId, projectId: 'project-a', connection: 'connection-a' });
  try {
    for (let i = 0; i < 1000; i++) {
      assert.equal(queue.addTaskadeUpdateTask(`run-${i}`, task(`run-${i}`)), true);
    }
    assert.equal(queue.addTaskadeUpdateTask('run-new', task('run-new')), false);
    assert.equal(Object.keys(queue.taskadeUpdateTasks).length, 1000);
    assert.ok(queue.taskadeUpdateTasks['run-0']);
    assert.equal(queue.taskadeUpdateTasks['run-new'], undefined);
  } finally {
    for (const runId of Object.keys(queue.taskadeUpdateTasks)) delete queue.taskadeUpdateTasks[runId];
  }
});

test('sends a queued run to the project that was selected when it was queued', async (t) => {
  const { queue, Robot, Run, api } = await loadTaskadeQueue();
  t.mock.method(Robot, 'findOne', async () => robotRow({ taskade_access_token: 'token-a', taskade_project_id: 'project-b' }));
  t.mock.method(Run, 'findOne', async () => ({
    runId: 'run-1',
    status: 'success',
    finishedAt: 'today',
    serializableOutput: { scrapeList: { 'List 1': [{ Name: 'Blue mug' }] } },
  }) as any);
  const create = t.mock.method(api, 'createTaskadeTasks', async () => 1);

  await queue.updateTaskade({
    robotId: 'robot-1',
    runId: 'run-1',
    projectId: 'project-a',
    connection: queue.taskadeConnectionVersion('token-a'),
  });

  assert.equal(create.mock.callCount(), 1);
  assert.equal(create.mock.calls[0].arguments[0], 'token-a');
  assert.equal(create.mock.calls[0].arguments[1], 'project-a');
});

test('skips a queued run when the Taskade connection was removed or replaced', async (t) => {
  const { queue, Robot, Run, api } = await loadTaskadeQueue();
  const findRobot = t.mock.method(Robot, 'findOne', async () => robotRow({ taskade_access_token: 'token-b', taskade_project_id: 'project-b' }));
  const findRun = t.mock.method(Run, 'findOne', async () => null);
  const create = t.mock.method(api, 'createTaskadeTasks', async () => 1);
  const task = { robotId: 'robot-1', runId: 'run-1', projectId: 'project-a', connection: queue.taskadeConnectionVersion('token-a') };

  await queue.updateTaskade(task);
  findRobot.mock.mockImplementation(async () => robotRow({ taskade_access_token: null, taskade_project_id: null }));
  await queue.updateTaskade(task);

  assert.equal(findRun.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});
