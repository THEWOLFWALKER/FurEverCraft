type StopOutcome = 'clean' | 'forced' | 'uncertain';
type SlotOnlyResult = {
  before: any;
  write: any;
  after: any;
  executions: any[];
  effects: any;
};
type Checks = {
  preflight(): void;
  start(): Promise<void>;
  doctor(): Promise<void>;
  smoke(): Promise<void>;
  stop(): Promise<StopOutcome>;
  log(code: string): void;
};
type Timeouts = { startupMs: number; httpMs: number; gracefulMs: number; terminateMs: number };
export function ownedLoopbackUrl(line: string): string | undefined;
export function runChecks(mode: 'smoke' | 'doctor' | 'preflight', io: Checks, fallback?: Checks['log']): Promise<boolean>;
export function fixtureIo(root: string, log: Checks['log'], preflight?: Checks['preflight'], options?: Partial<Timeouts & { cwd: string }>): Checks & { slotOnly(): Promise<SlotOnlyResult> };
export function assertHarvestEvidence(before: any, after: any, executions: any[], effects: any): void;
export function harvestIo(root: string, log: Checks['log'], preflight?: Checks['preflight'], options?: Partial<{ cwd: string }>): Checks;
