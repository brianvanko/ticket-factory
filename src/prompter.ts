import { createInterface } from 'node:readline';

/**
 * Asking a person a question on the terminal. Commands that prompt take a `Prompter`, so a test can script the answers.
 *
 * What a caller must know: `askHidden` never echoes what is typed and never returns it anywhere but to the caller. Do not print or log
 * its result. On a terminal that is not interactive, ask first with `process.stdin.isTTY`.
 */
export interface Prompter {
  ask(question: string, fallback?: string): Promise<string>;
  askHidden(question: string): Promise<string>;
  confirm(question: string, fallback: boolean): Promise<boolean>;
}

/** Asks for a value on the terminal without echoing it. */
export function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let text = '';
    const onData = (ch: string): void => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(text);
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f') text = text.slice(0, -1);
        else text += c;
      }
    };
    stdin.on('data', onData);
  });
}

function askLine(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

export function terminalPrompter(): Prompter {
  return {
    ask: async (question, fallback) => {
      const a = (await askLine(fallback ? `${question} [${fallback}] ` : `${question} `)).trim();
      return a || fallback || '';
    },
    askHidden,
    confirm: async (question, fallback) => {
      const a = (await askLine(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
      if (a === '') return fallback;
      return a === 'y' || a === 'yes';
    },
  };
}
