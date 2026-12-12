import { nextId } from '../contracts/index.js';
import type { EventHub } from '../diagnostics/events.js';
import type { AgentLoop } from './router.js';

export type TurnPriority = 'next-turn' | 'next-step';
type Result = Awaited<ReturnType<AgentLoop['run']>>;
type Pending = {
  text: string;
  priority: TurnPriority;
  signal: AbortSignal;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
};

/** In-process inbox. AgentLoop owns provider, transcript, cancellation and tools. */
export class CoreSeam {
  private inbox: Pending[] = [];
  private active = false;
  constructor(private readonly events: EventHub, private readonly loop: AgentLoop) {}

  send(text: string, priority: TurnPriority = 'next-turn'): Promise<Result> {
    if (this.inbox.length >= 8) return Promise.reject(new Error('agent-loop-queue-full'));
    return new Promise((resolve, reject) => {
      this.inbox.push({ text, priority, signal: this.loop.turnSignal, resolve, reject });
      this.events.publish('agent.turn-queued', { id: nextId('turn'), priority });
      this.dispatch();
    });
  }

  private dispatch(): void {
    if (this.active) return;
    const turn = this.inbox.shift();
    if (!turn) return;
    this.active = true;
    const paired = [turn];
    const run = this.loop.run([{ role: 'user', content: turn.text }], undefined, turn.signal, {
      onPairedTools: () => {
        if (turn.signal.aborted) return;
        this.inbox = this.inbox.filter(item => {
          if (item.priority !== 'next-step' || item.signal.aborted) return true;
          this.loop.providerSession!.history.append({ role: 'user', content: item.text });
          paired.push(item);
          return false;
        });
      },
    });
    // Text-only replies have no tool boundary; pending messages then run as fresh turns.
    void run.then(
      result => paired.forEach(item => item.resolve(result)),
      error => paired.forEach(item => item.reject(error)),
    ).finally(() => { this.active = false; this.dispatch(); });
  }
}
