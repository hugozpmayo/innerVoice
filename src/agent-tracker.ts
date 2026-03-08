// Agent Tracker for InnerVoice
// Unified agent tracking for all Claude instances

export type AgentSource = 'mcp' | 'spawn';
export type AgentStatus = 'active' | 'idle' | 'dead';

export interface Agent {
  id: string;
  label: string;              // "A", "B", "C" per project
  projectName: string;
  projectPath: string;
  worktreeBranch?: string;    // git worktree branch if isolated
  worktreePath?: string;      // git worktree directory if isolated
  source: AgentSource;
  pid?: number;
  startTime: Date;
  lastHeartbeat: Date;
  status: AgentStatus;
  taskDescription?: string;
}

const agents = new Map<string, Agent>();

// Label counter per project
const labelCounters = new Map<string, number>();

function nextLabel(projectName: string): string {
  const count = labelCounters.get(projectName) || 0;
  labelCounters.set(projectName, count + 1);
  return String.fromCharCode(65 + count); // A, B, C, ...
}

export function registerAgent(opts: {
  id: string;
  projectName: string;
  projectPath: string;
  source: AgentSource;
  pid?: number;
  worktreeBranch?: string;
  worktreePath?: string;
  taskDescription?: string;
}): Agent {
  const existing = agents.get(opts.id);
  if (existing) {
    existing.lastHeartbeat = new Date();
    existing.status = 'active';
    if (opts.taskDescription !== undefined) existing.taskDescription = opts.taskDescription;
    if (opts.pid !== undefined) existing.pid = opts.pid;
    return existing;
  }

  const agent: Agent = {
    id: opts.id,
    label: nextLabel(opts.projectName),
    projectName: opts.projectName,
    projectPath: opts.projectPath,
    source: opts.source,
    pid: opts.pid,
    worktreeBranch: opts.worktreeBranch,
    worktreePath: opts.worktreePath,
    startTime: new Date(),
    lastHeartbeat: new Date(),
    status: 'active',
    taskDescription: opts.taskDescription,
  };

  agents.set(opts.id, agent);
  return agent;
}

export function unregisterAgent(id: string): boolean {
  return agents.delete(id);
}

export function heartbeat(id: string): boolean {
  const agent = agents.get(id);
  if (!agent) return false;
  agent.lastHeartbeat = new Date();
  agent.status = 'active';
  return true;
}

export function getAgent(id: string): Agent | undefined {
  return agents.get(id);
}

export function listAgents(projectName?: string): Agent[] {
  const all = Array.from(agents.values());
  if (projectName) {
    return all.filter(a => a.projectName.toLowerCase() === projectName.toLowerCase());
  }
  return all;
}

export function findAgentByLabel(projectName: string, label: string): Agent | undefined {
  return Array.from(agents.values()).find(
    a => a.projectName.toLowerCase() === projectName.toLowerCase() &&
         a.label.toUpperCase() === label.toUpperCase()
  );
}

// Returns agents that missed heartbeat for longer than thresholdMs
export function checkForDeadAgents(thresholdMs: number = 90_000): Agent[] {
  const now = Date.now();
  const dead: Agent[] = [];

  for (const agent of agents.values()) {
    const elapsed = now - agent.lastHeartbeat.getTime();
    if (elapsed > thresholdMs && agent.status !== 'dead') {
      agent.status = 'dead';
      dead.push(agent);
    }
  }

  return dead;
}

// Remove all dead agents (call after alerting)
// Safe: Map iteration handles deletions per ES2015 spec
export function purgeDeadAgents(): number {
  let count = 0;
  for (const [id, agent] of agents.entries()) {
    if (agent.status === 'dead') {
      agents.delete(id);
      count++;
    }
  }
  return count;
}
