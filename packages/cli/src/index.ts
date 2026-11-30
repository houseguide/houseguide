#!/usr/bin/env node

import { basename } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

import { isCancel, select } from '@clack/prompts';
import { chalkStderr as color } from 'chalk';

import { version } from '../package.json';
import { runClaude } from './agents/claude.ts';
import { runCodex } from './agents/codex.ts';
import { runCommandCode } from './agents/command-code.ts';
import { type AgentChoice, type AgentName, selectAgent } from './agents/select.ts';
import { deliverDraft } from './deliver.ts';
import { help } from './help.ts';
import { parseOptions } from './options.ts';
import { resolveDestination, resolveProjectRoot } from './project.ts';
import { buildGenerationPrompt } from './prompt.ts';
import { readDestination } from './review.ts';
import { createSpinner } from './spinner.ts';

function askTerminal(message: string): Promise<string> {
  return new Promise((resolve) => {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    terminal.once('close', () => resolve(''));
    terminal.question(message, (answer) => {
      resolve(answer);
      terminal.close();
    });
  });
}

async function chooseAgent(choices: AgentChoice[]): Promise<AgentName> {
  const choice = await select({
    message: 'Choose an agent',
    options: choices.map(({ value, label }) => ({ value, label, hint: value })),
    input: process.stdin,
    output: process.stderr
  });
  if (isCancel(choice)) {
    throw new Error('Agent selection canceled.');
  }
  return choice;
}

try {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(help);
  } else if (options.version) {
    console.log(version);
  } else {
    const invocationDirectory = process.cwd();
    const projectRoot = resolveProjectRoot(invocationDirectory);
    const destination = resolveDestination(projectRoot, invocationDirectory, options.output);
    const previous = readDestination(destination);
    const ask = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY ? askTerminal : undefined;
    const { agent, model, effort } = await selectAgent(options, ask && chooseAgent);
    const prompt = buildGenerationPrompt(projectRoot, options.prompt);
    const runAgent = { codex: runCodex, claude: runClaude, cmd: runCommandCode }[agent];
    const spinner = createSpinner(process.stderr);
    const runner = model === undefined ? agent : `${agent}/${model}`;
    spinner.start(
      `Drafting ${color.bold(basename(destination))} with ${color.cyan(runner)}${effort === undefined ? '' : color.dim(` (${effort} effort)`)}`
    );
    let draft: Awaited<ReturnType<typeof runAgent>>;
    try {
      draft = await runAgent(projectRoot, prompt, model, effort);
    } finally {
      spinner.stop();
    }
    await deliverDraft(draft, destination, previous, {
      yes: options.yes,
      stdout: process.stdout,
      stderr: process.stderr,
      ask
    });
  }
} catch (error) {
  console.error(`houseguide: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
