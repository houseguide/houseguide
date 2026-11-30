import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';

// Labs that a harness runs natively. Command Code hosts many labs, so it accepts any.
const agents = {
  codex: { name: 'Codex', executable: 'codex', labs: ['openai'], install: 'https://developers.openai.com/codex/cli/' },
  claude: {
    name: 'Claude Code',
    executable: 'claude',
    labs: ['anthropic'],
    install: 'https://code.claude.com/docs/en/setup'
  },
  cmd: { name: 'Command Code', executable: 'command-code', labs: undefined, install: 'https://commandcode.ai/docs' }
} as const satisfies Record<string, { name: string; executable: string; labs?: readonly string[]; install: string }>;
export type AgentName = keyof typeof agents;
const agentNames = Object.keys(agents) as AgentName[];

export interface AgentChoice {
  value: AgentName;
  label: string;
}

export interface AgentRequest {
  agent?: string;
  model?: string;
  effort?: string;
}
export interface AgentSelection {
  agent: AgentName;
  model?: string;
  effort?: string;
}

function isAgentName(value: string): value is AgentName {
  return (agentNames as string[]).includes(value);
}

function runs(agent: AgentName, lab: string | undefined): boolean {
  const labs: readonly string[] | undefined = agents[agent].labs;
  return lab === undefined || labs === undefined || labs.includes(lab);
}

export async function selectAgent(
  { agent: requested, model, effort }: AgentRequest,
  choose?: (choices: AgentChoice[]) => Promise<AgentName>
): Promise<AgentSelection> {
  if (requested !== undefined && !isAgentName(requested)) {
    throw new Error(`Use --agent with ${agentNames.join(', ')}.`);
  }
  let agent: AgentName | undefined = requested;
  if (model !== undefined && !model.trim()) {
    throw new Error('Use --model with <lab/model>, such as openai/<model>, or a model name.');
  }

  // A harness name in front of the model is the shorthand for --agent.
  let lab: string | undefined;
  let slash = model?.indexOf('/') ?? -1;
  if (model !== undefined && slash > 0 && isAgentName(model.slice(0, slash))) {
    const named: AgentName = model.slice(0, slash) as AgentName;
    if (agent !== undefined && agent !== named) {
      throw new Error(`--model names ${named} but --agent names ${agent}.`);
    }
    agent = named;
    model = model.slice(slash + 1);
    if (!model.trim()) {
      throw new Error(`Use --model with ${named}/<model>.`);
    }
    slash = model.indexOf('/');
  }
  if (model !== undefined && slash > 0) {
    lab = model.slice(0, slash);
  }

  let selected: AgentName;
  if (agent !== undefined) {
    selected = agent;
    if (!runs(selected, lab)) {
      throw new Error(`${agents[selected].name} does not run ${lab} models.`);
    }
  } else {
    const candidates = agentNames.filter((name) => runs(name, lab));
    const available = candidates.filter(
      (name) => spawnSync(agents[name].executable, ['--version'], { stdio: 'ignore', timeout: 3000 }).status === 0
    );
    const [first] = available;
    if (!first) {
      const install = candidates.map((name) => `${agents[name].name} (${agents[name].install})`).join(', ');
      throw new Error(lab === undefined ? `Install ${install}.` : `To run ${lab} models, install ${install}.`);
    }
    selected = first;
    if (available.length > 1) {
      if (!choose) {
        throw new Error(`Multiple agents can run this model. Specify --agent with ${available.join(', ')}.`);
      }
      selected = await choose(available.map((name) => ({ value: name, label: agents[name].name })));
      if (!available.includes(selected)) {
        throw new Error(`Specify --agent with ${available.join(', ')}.`);
      }
    }
  }

  // Codex and Claude Code take the bare model name; Command Code takes lab/model.
  if (model !== undefined && lab !== undefined && agents[selected].labs !== undefined) {
    model = model.slice(slash + 1);
  }
  if (model === undefined && selected === 'codex') {
    model = await readCodexModel();
  }
  return { agent: selected, model, effort };
}

function readCodexModel(): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--stdio'], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => finish(new Error('Timed out reading the configured Codex model.')), 10_000);

    let finished = false;

    function finish(error?: Error, model?: string) {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timeout);
      lines.close();
      child.kill();
      if (error) {
        reject(error);
      } else {
        resolve(model);
      }
    }

    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.once('error', finish);
    child.stdin.once('error', finish);
    child.once('exit', () => finish(new Error('Codex exited before returning its configuration.')));
    lines.on('line', (line) => {
      let reply: { id?: number; error?: unknown; result?: { config?: { model?: unknown } } };
      try {
        reply = JSON.parse(line);
      } catch {
        finish(new Error('Codex returned invalid configuration output.'));
        return;
      }
      if (reply.error && (reply.id === 1 || reply.id === 2)) {
        finish(new Error('Could not read the configured Codex model.'));
      } else if (reply.id === 1) {
        send({ jsonrpc: '2.0', method: 'initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'config/read', params: {} });
      } else if (reply.id === 2) {
        const model: unknown = reply.result?.config?.model;
        finish(undefined, typeof model === 'string' ? model : undefined);
      }
    });
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'houseguide', version: '0.1.0' }, capabilities: { experimentalApi: true } }
    });
  });
}
