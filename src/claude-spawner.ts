// Claude Spawner for InnerVoice
// Spawns Claude Code instances remotely from Telegram

import { spawn, execSync, ChildProcess } from 'child_process';
import { findProject, touchProject } from './project-registry.js';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { registerAgent, unregisterAgent, heartbeat as agentHeartbeat } from './agent-tracker.js';

// Load .env file from a directory and return as object
function loadEnvFile(dirPath: string): Record<string, string> {
  const envPath = join(dirPath, '.env');
  const envVars: Record<string, string> = {};

  if (existsSync(envPath)) {
    try {
      const content = readFileSync(envPath, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const eqIndex = trimmed.indexOf('=');
        if (eqIndex > 0) {
          const key = trimmed.substring(0, eqIndex).trim();
          let value = trimmed.substring(eqIndex + 1).trim();
          if ((value.startsWith('"') && value.endsWith('"')) ||
              (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          }
          envVars[key] = value;
        }
      }
      console.log(`[SPAWN] Loaded ${Object.keys(envVars).length} env vars from ${envPath}`);
    } catch (error) {
      console.error(`[SPAWN] Failed to load .env from ${envPath}:`, error);
    }
  }

  return envVars;
}

interface SpawnedProcess {
  agentId: string;
  projectName: string;
  projectRootPath: string;  // Original project root (for worktree cleanup)
  process: ChildProcess;
  startTime: Date;
  initialPrompt?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  heartbeatInterval?: NodeJS.Timeout;
  onOutput?: (data: string, isError: boolean) => void;
}

// Keyed by agentId (not projectName) — allows multiple agents per project
const activeProcesses = new Map<string, SpawnedProcess>();

// Track last session ID per agent (for --resume)
const agentLastSessionId = new Map<string, string>();

// Get last session ID for a project (for --resume) — finds most recent agent
export function getLastSessionId(projectName: string): string | undefined {
  for (const [agentId, sp] of activeProcesses.entries()) {
    if (sp.projectName === projectName) {
      return agentLastSessionId.get(agentId);
    }
  }
  // Fallback: check all stored IDs
  for (const [agentId, sessionId] of agentLastSessionId.entries()) {
    if (agentId.startsWith(projectName)) {
      return sessionId;
    }
  }
  return undefined;
}

// Create a git worktree for isolated work
function createWorktree(projectPath: string, branchName: string): string {
  const worktreeDir = join(projectPath, '.claude', 'worktrees', branchName);
  try {
    execSync(`git worktree add "${worktreeDir}" -b "${branchName}"`, {
      cwd: projectPath,
      stdio: 'pipe',
    });
    console.log(`[WORKTREE] Created worktree: ${worktreeDir} (branch: ${branchName})`);
    return worktreeDir;
  } catch (error: any) {
    // Branch may already exist — try without -b
    try {
      execSync(`git worktree add "${worktreeDir}" "${branchName}"`, {
        cwd: projectPath,
        stdio: 'pipe',
      });
      return worktreeDir;
    } catch {
      throw new Error(`Failed to create worktree: ${error.message}`);
    }
  }
}

// Remove a git worktree
function removeWorktree(projectPath: string, worktreeDir: string): void {
  try {
    execSync(`git worktree remove "${worktreeDir}" --force`, {
      cwd: projectPath,
      stdio: 'pipe',
    });
    console.log(`[WORKTREE] Removed worktree: ${worktreeDir}`);
  } catch (error) {
    console.error(`[WORKTREE] Failed to remove worktree:`, error);
  }
}

// Generate a unique agent ID
function generateAgentId(projectName: string): string {
  return `${projectName}-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
}

// Spawn Claude in a project
export async function spawnClaude(
  projectName: string,
  initialPrompt?: string,
  onOutput?: (data: string, isError: boolean) => void,
  resumeSessionId?: string,
  options?: { useWorktree?: boolean; taskDescription?: string }
): Promise<{ success: boolean; message: string; pid?: number; agentId?: string }> {
  // If NOT using worktree, check for existing agent on this project (backward compat)
  if (!options?.useWorktree) {
    const existing = Array.from(activeProcesses.values()).find(
      sp => sp.projectName === projectName && !sp.worktreeBranch
    );
    if (existing) {
      console.log(`[SPAWN] ❌ BLOCKED: Claude already running in ${projectName} on main (agentId: ${existing.agentId})`);
      return {
        success: false,
        message: `Claude is already running in ${projectName}. Use --worktree to spawn an additional agent.`
      };
    }
  }

  // Find project in registry
  const project = await findProject(projectName);
  if (!project) {
    return {
      success: false,
      message: `Project "${projectName}" not found in registry. Register it first with: /register ProjectName /path/to/project`
    };
  }

  const agentId = generateAgentId(projectName);
  let workingDir = project.path;
  let worktreeBranch: string | undefined;
  let worktreePath: string | undefined;

  // Create worktree if requested
  if (options?.useWorktree) {
    const branchName = `agent-${agentId.substring(agentId.length - 8)}`;
    try {
      worktreePath = createWorktree(project.path, branchName);
      worktreeBranch = branchName;
      workingDir = worktreePath;
    } catch (error: any) {
      return {
        success: false,
        message: `Failed to create worktree: ${error.message}`
      };
    }
  }

  try {
    const projectEnv = loadEnvFile(project.path);

    const isWindows = process.platform === 'win32';
    const args: string[] = [];
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId);
    }
    if (initialPrompt) {
      const prompt = isWindows ? `"${initialPrompt.replace(/"/g, '\\"')}"` : initialPrompt;
      args.push('-p', prompt);
    }
    args.push('--dangerously-skip-permissions');
    args.push('--output-format', 'json');

    console.log(`[SPAWN] ▶ Spawning Claude agent ${agentId}`);
    console.log(`[SPAWN]   project: ${projectName}, cwd: ${workingDir}`);
    console.log(`[SPAWN]   worktree: ${worktreeBranch || 'NONE (main)'}`);
    console.log(`[SPAWN]   prompt: "${initialPrompt || 'NONE'}"`);

    const claudeCmd = isWindows ? 'claude.cmd' : 'claude';

    const claudeProcess = spawn(claudeCmd, args, {
      cwd: workingDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWindows,
      shell: isWindows,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            !key.startsWith('CLAUDECODE') && !key.startsWith('CLAUDE_CODE')
          )
        ),
        ...projectEnv,
        INNERVOICE_SPAWNED: '1',
        INNERVOICE_AGENT_ID: agentId,
      }
    });

    // Send heartbeats on behalf of spawned agent (spawned CLIs don't use MCP)
    const hbInterval = setInterval(() => {
      agentHeartbeat(agentId);
    }, 30_000);

    const spawned: SpawnedProcess = {
      agentId,
      projectName,
      projectRootPath: project.path,
      process: claudeProcess,
      startTime: new Date(),
      initialPrompt,
      worktreeBranch,
      worktreePath,
      heartbeatInterval: hbInterval,
      onOutput
    };

    activeProcesses.set(agentId, spawned);

    // Register with unified agent tracker
    registerAgent({
      id: agentId,
      projectName,
      projectPath: workingDir,
      source: 'spawn',
      pid: claudeProcess.pid,
      worktreeBranch,
      worktreePath,
      taskDescription: options?.taskDescription || initialPrompt,
    });

    await touchProject(projectName);

    // Handle stdout — parse JSON output
    let stdoutBuffer = '';
    if (claudeProcess.stdout) {
      claudeProcess.stdout.on('data', (data) => {
        stdoutBuffer += data.toString();
      });

      claudeProcess.on('close', (code) => {
        console.log(`[${agentId}] CLOSE (code: ${code}), buffer: ${stdoutBuffer.length} bytes`);
        try {
          const result = JSON.parse(stdoutBuffer.trim());
          if (result.session_id) {
            agentLastSessionId.set(agentId, result.session_id);
          }
          const textContent = result.result || '';
          if (textContent && onOutput) {
            onOutput(textContent, false);
          }
        } catch {
          const output = stdoutBuffer.trim();
          if (output && onOutput) {
            onOutput(output, false);
          }
        }
      });
    }

    // Handle stderr
    if (claudeProcess.stderr) {
      claudeProcess.stderr.on('data', (data) => {
        const output = data.toString().trim();
        if (output) {
          console.error(`[${agentId}] STDERR: ${output}`);
        }
      });
    }

    // Handle exit
    claudeProcess.on('exit', (code) => {
      console.log(`🛑 Agent ${agentId} exited (code: ${code})`);
      if (spawned.heartbeatInterval) clearInterval(spawned.heartbeatInterval);
      activeProcesses.delete(agentId);
      unregisterAgent(agentId);
    });

    claudeProcess.on('error', (error) => {
      console.error(`❌ Agent ${agentId} error: ${error.message}`);
      if (spawned.heartbeatInterval) clearInterval(spawned.heartbeatInterval);
      activeProcesses.delete(agentId);
      unregisterAgent(agentId);
      if (onOutput) {
        onOutput(`Failed to start Claude: ${error.message}`, true);
      }
    });

    const label = worktreeBranch ? ` (worktree: ${worktreeBranch})` : '';
    return {
      success: true,
      message: `✅ Agent started in ${projectName}${label}${initialPrompt ? ` — "${initialPrompt}"` : ''}`,
      pid: claudeProcess.pid,
      agentId,
    };
  } catch (error: any) {
    // Clean up worktree on failure
    if (worktreePath) {
      removeWorktree(project.path, worktreePath);
    }
    return {
      success: false,
      message: `Failed to spawn Claude: ${error.message}`
    };
  }
}

// Kill a spawned Claude process (by project name — kills first match, or by agentId)
export function killClaude(identifier: string): { success: boolean; message: string } {
  // Try as agentId first
  let spawned = activeProcesses.get(identifier);

  // Fallback: find by project name
  if (!spawned) {
    spawned = Array.from(activeProcesses.values()).find(
      sp => sp.projectName.toLowerCase() === identifier.toLowerCase()
    );
  }

  if (!spawned) {
    return {
      success: false,
      message: `No active Claude process found for ${identifier}`
    };
  }

  try {
    spawned.process.kill('SIGTERM');
    if (spawned.heartbeatInterval) clearInterval(spawned.heartbeatInterval);
    activeProcesses.delete(spawned.agentId);
    unregisterAgent(spawned.agentId);

    // Clean up worktree if applicable
    if (spawned.worktreePath) {
      removeWorktree(spawned.projectRootPath, spawned.worktreePath);
    }

    return {
      success: true,
      message: `✅ Agent ${spawned.agentId} terminated in ${spawned.projectName}`
    };
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to kill process: ${error.message}`
    };
  }
}

// Get session URL (unused, kept for interface compat)
export function getSessionUrl(_projectName: string): string | null {
  return null;
}

// List all spawned processes
export function listSpawnedProcesses(): Array<{
  agentId: string;
  projectName: string;
  pid?: number;
  startTime: Date;
  initialPrompt?: string;
  runningMinutes: number;
  worktreeBranch?: string;
}> {
  return Array.from(activeProcesses.values()).map(sp => ({
    agentId: sp.agentId,
    projectName: sp.projectName,
    pid: sp.process.pid,
    startTime: sp.startTime,
    initialPrompt: sp.initialPrompt,
    runningMinutes: Math.floor((Date.now() - sp.startTime.getTime()) / 60000),
    worktreeBranch: sp.worktreeBranch,
  }));
}

// Check if Claude is running in a project (any agent)
export function isClaudeRunning(projectName: string): boolean {
  return Array.from(activeProcesses.values()).some(
    sp => sp.projectName.toLowerCase() === projectName.toLowerCase()
  );
}
