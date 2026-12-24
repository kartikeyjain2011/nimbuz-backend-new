import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client, type ConnectConfig } from 'ssh2';
import { InventoryService, type InventoryReportBody } from './inventory.service';

/** One rig to scan. Set INVENTORY_PULL_TARGETS as JSON, e.g. [{"host":"10.0.0.12","username":"nimbus","password":"…"}]. */
type Target = { host: string; port?: number; username: string; password?: string; privateKeyPath?: string; name?: string };

export type PullResult = { host: string; ok: boolean; games?: number; matched?: number; created?: number; removed?: number; error?: string; at: string };

const REMOTE_SCRIPT = 'C:/Nimbus/report-inventory.ps1';

/**
 * Background game-inventory fetch: on a timer the backend SSHes into each rig (Windows OpenSSH), uploads the
 * scanner script, runs it in dry-run mode (it only lists the Steam / Epic / GOG games on the NVMesh NIMBUSGAME
 * disk) and stores the result — the website only ever reads that stored list.
 * The VM can also push the same report itself (report-inventory.ps1 -Install); both end up in InventoryService.ingest.
 */
@Injectable()
export class InventoryPullerService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(InventoryPullerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  last: PullResult[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly inventory: InventoryService,
  ) {}

  private get targets(): Target[] {
    try {
      const raw = this.config.get<string>('INVENTORY_PULL_TARGETS');
      return raw ? (JSON.parse(raw) as Target[]) : [];
    } catch {
      this.log.error('INVENTORY_PULL_TARGETS is not valid JSON');
      return [];
    }
  }

  get enabled() {
    return this.targets.length > 0;
  }

  onModuleInit() {
    if (!this.enabled) return;
    const minutes = Number(this.config.get('INVENTORY_PULL_MINUTES') ?? 60);
    this.log.log(`Background game inventory: ${this.targets.length} rig(s), every ${minutes} min`);
    setTimeout(() => void this.pullAll(), 20_000); // shortly after boot
    this.timer = setInterval(() => void this.pullAll(), minutes * 60_000);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Scan every configured rig now (also used by the admin "refresh" endpoint). */
  async pullAll(): Promise<PullResult[]> {
    if (this.running) return this.last;
    this.running = true;
    try {
      const results: PullResult[] = [];
      for (const t of this.targets) results.push(await this.pull(t));
      this.last = results;
      return results;
    } finally {
      this.running = false;
    }
  }

  private async pull(t: Target): Promise<PullResult> {
    const at = new Date().toISOString();
    try {
      const script = await readFile(join(process.cwd(), 'deploy/agent/report-inventory.ps1'), 'utf8');
      const out = await this.runRemote(t, script);
      // the dry run prints log lines, then the JSON report as its last line
      const json = out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
      if (!json) throw new Error(`no report in output: ${out.slice(-300)}`);
      const body = JSON.parse(json) as InventoryReportBody;
      if (t.name) body.vm = t.name;
      const r = await this.inventory.ingest(body);
      this.log.log(`inventory ${t.host}: ${r.received} games (${r.matched} matched, ${r.created} new, ${r.removed} removed)`);
      return { host: t.host, ok: true, games: r.received, matched: r.matched, created: r.created, removed: r.removed, at };
    } catch (e) {
      this.log.warn(`inventory ${t.host} failed: ${(e as Error).message}`);
      return { host: t.host, ok: false, error: (e as Error).message, at };
    }
  }

  /** SSH in, upload the scanner script over SFTP, run it with -DryRun and return stdout. */
  private async runRemote(t: Target, script: string): Promise<string> {
    const auth: ConnectConfig = {
      host: t.host,
      port: t.port ?? 22,
      username: t.username,
      readyTimeout: 20_000,
      ...(t.password && { password: t.password }),
      ...(t.privateKeyPath && { privateKey: await readFile(t.privateKeyPath) }),
    };
    return new Promise<string>((resolve, reject) => {
      const conn = new Client();
      const fail = (e: Error) => {
        conn.end();
        reject(e);
      };
      conn
        .on('ready', () => {
          conn.sftp((err, sftp) => {
            if (err) return fail(err);
            // C:/Nimbus may not exist yet; mkdir errors (already exists) are fine
            sftp.mkdir('C:/Nimbus', () => {
              sftp.writeFile(REMOTE_SCRIPT, script, (werr) => {
                if (werr) return fail(werr);
                conn.exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${REMOTE_SCRIPT}" -DryRun`, (xerr, stream) => {
                  if (xerr) return fail(xerr);
                  let stdout = '';
                  let stderr = '';
                  const kill = setTimeout(() => fail(new Error('scan timed out after 5 minutes')), 5 * 60_000);
                  stream
                    .on('close', (code: number) => {
                      clearTimeout(kill);
                      conn.end();
                      if (code !== 0) reject(new Error(`scanner exited ${code}: ${(stderr || stdout).slice(-400)}`));
                      else resolve(stdout);
                    })
                    .on('data', (d: Buffer) => (stdout += d.toString()));
                  stream.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
                });
              });
            });
          });
        })
        .on('error', fail)
        .connect(auth);
    });
  }
}
