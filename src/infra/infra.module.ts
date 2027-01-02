import { Body, ConflictException, Controller, ForbiddenException, Get, Global, Headers, HttpCode, Module, Param, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { InventoryService } from './inventory.service';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { PlanId } from '@prisma/client';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsEnum, IsIP, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, MaxLength, Min, ValidateNested } from 'class-validator';
import { ActivityLog } from '../activity/activity-log.service';
import { CurrentUser, Public, type AuthUser } from '../auth/auth';
import { MailService } from '../mail/mail.service';
import { InventoryPullerService } from './inventory-puller.service';
import { KubeService } from './kube.service';
import type { LaunchFacts } from './launch.rules';
import { LaunchService, type RigClean } from './launch.service';
import { RigsService, type ManagedPc } from './rigs.service';
import { RigReportService, type RigReport } from './rig-report.service';
import { PcLoadService } from './pc-load.service';
import { StreamGatewayService } from './stream-gateway.service';
import { StreamPassService } from './stream-pass.service';
import { StreamTokenService } from './stream-token.service';
import { ANN, LABEL, PUBLIC_IP_ANNOTATION, VmPoolService } from './vm-pool.service';

class VerifyTokenDto {
  @IsString() token!: string;
}

/** Only types and lengths are checked here; a number out of range is left out and the rest of the report still counts. */
class RigReportDto implements RigReport {
  @IsString() @MaxLength(200) vm!: string;
  @IsOptional() @IsString() @MaxLength(64) at?: string;
  @IsOptional() @IsString() @MaxLength(64) bootedAt?: string;
  @IsOptional() @IsNumber() cpuPercent?: number;
  @IsOptional() @IsNumber() memoryPercent?: number;
  @IsOptional() @IsNumber() gpuPercent?: number;
  @IsOptional() @IsNumber() encoderPercent?: number;
  @IsOptional() @IsNumber() gpuMemMiB?: number;
  @IsOptional() @IsNumber() gpuTempC?: number;
  @IsOptional() @IsNumber() cpuTempC?: number;
  @IsOptional() @IsString() @MaxLength(64) hostVersion?: string;
  @IsOptional() @IsString() @MaxLength(64) hostSha256?: string;
  @IsOptional() @IsString() @MaxLength(64) hostStartedAt?: string;
  @IsOptional() @IsBoolean() secureBoot?: boolean;
  @IsOptional() @IsBoolean() testSigning?: boolean;
  @IsOptional() @IsString() @MaxLength(260) processName?: string;
  @IsOptional() @IsString() @MaxLength(500) processPath?: string;
  @IsOptional() @IsInt() exitCode?: number;
  @IsOptional() @IsString() @MaxLength(500) pipelineError?: string;
}

class LaunchFactsDto implements LaunchFacts {
  @IsString() @MaxLength(64) id!: string;
  @IsInt() attempt!: number;
  @IsOptional() @IsString() @MaxLength(64) error?: string | null;
  @IsOptional() @IsBoolean() launcherUp?: boolean;
  @IsOptional() @IsBoolean() signedIn?: boolean | null;
  @IsOptional() @IsBoolean() updating?: boolean;
  @IsOptional() @IsString() @MaxLength(500) program?: string | null;
  @IsOptional() @IsString() @MaxLength(500) other?: string | null;
  @IsOptional() @IsBoolean() byLauncher?: boolean | null;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(500, { each: true }) blocked?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(200, { each: true }) broken?: string[];
  @IsOptional() @IsIn(['agreement', 'question', 'setup', 'account']) asks?: 'agreement' | 'question' | 'setup' | 'account' | null;
  @IsOptional() @IsString() @MaxLength(20) second?: string | null;
  @IsOptional() @IsNumber() secondGone?: number;
  @IsOptional() @IsNumber() installing?: number;
  @IsOptional() @IsInt() @Min(0) reloads?: number;
  @IsOptional() @IsNumber() launcherGone?: number;
  @IsOptional() @IsNumber() signedOut?: number;
  @IsOptional() @IsBoolean() owned?: boolean | null;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(100, { each: true }) library?: string[] | null;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(100, { each: true }) owns?: string[] | null;
  @IsOptional() @IsNumber() aliveSeconds?: number;
  @IsOptional() @IsNumber() ranSeconds?: number | null;
  @IsOptional() @IsNumber() goneSeconds?: number | null;
  @IsOptional() @IsBoolean() cleaned?: boolean;
}

class RigSetupDto {
  @IsString() @MaxLength(200) vm!: string;
  /** where the stream manager found it in the cluster */
  @IsOptional() @IsIP(4) ip?: string;
}

class ManagedPcDto implements ManagedPc {
  @IsString() @Matches(/^[a-z0-9][a-z0-9.-]*$/) @MaxLength(200) name!: string;
  @IsIn(['standard', 'performance']) tier!: 'standard' | 'performance';
  @IsBoolean() ready!: boolean;
  @IsOptional() @IsIP(4) ip?: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsString() @MaxLength(253) node?: string;
  @IsOptional() @IsString() @Matches(/^[0-9a-f:.]{2,20}$/) card?: string;
}
class ManagedPcsDto {
  @IsArray() @ArrayMaxSize(5000) @ArrayUnique((p: ManagedPcDto) => p?.name) @ValidateNested({ each: true }) @Type(() => ManagedPcDto) pcs!: ManagedPcDto[];
}
class RigNamesDto {
  @IsArray() @ArrayMaxSize(5000) @IsString({ each: true }) @MaxLength(200, { each: true }) vms!: string[];
}

class RigCleanDto implements RigClean {
  @IsString() @MaxLength(64) id!: string;
  @IsBoolean() clean!: boolean;
  @IsArray() @ArrayMaxSize(60) @IsString({ each: true }) @MaxLength(200, { each: true }) left!: string[];
}

class RigSyncDto {
  @IsString() @MaxLength(200) vm!: string;
  @IsOptional() @ValidateNested() @Type(() => RigCleanDto) clean?: RigCleanDto;
  /** what the machine sees of the game it was told to open */
  @IsOptional() @ValidateNested() @Type(() => LaunchFactsDto) launch?: LaunchFactsDto;
}

class AssignGameDto {
  /** the game this installed copy is; leave it out to make it a game of its own */
  @IsOptional() @IsString() @MaxLength(200) game?: string;
}

class MailTestDto {
  @IsEmail() to!: string;
}

class VerifyNameDto {
  @IsString() name!: string;
}

class AdoptDto {
  @IsString() name!: string;
  @IsString() region!: string;
  @IsEnum(PlanId) tier!: PlanId;
  /** Public IP the VM's agent is reachable on → wss://ip-<dashed>.stream.playnimbuz.com:8443/ws */
  @IsOptional() @IsIP() publicIp?: string;
}

@ApiTags('infra')
@ApiBearerAuth()
@Controller('infra')
export class InfraController {
  constructor(
    private readonly kube: KubeService,
    private readonly pool: VmPoolService,
    private readonly tokens: StreamTokenService,
    private readonly config: ConfigService,
    private readonly inventoryService: InventoryService,
    private readonly puller: InventoryPullerService,
    private readonly mail: MailService,
    private readonly events: ActivityLog,
    private readonly rigs: RigsService,
    private readonly passes: StreamPassService,
    private readonly rigReports: RigReportService,
    private readonly launches: LaunchService,
  ) {}

  private admin(userId: string) {
    const admins = (this.config.get<string>('ADMIN_USER_IDS') ?? '').split(',').map((s) => s.trim());
    if (!admins.includes(userId)) throw new ForbiddenException();
  }

  /** Admin: VM pool per region/tier + cluster nodes. */
  @Get('pool')
  async poolStatus(@CurrentUser() { userId }: AuthUser) {
    this.admin(userId);
    const [capacity, nodes] = await Promise.all([this.pool.capacity(), this.kube.enabled ? this.kube.nodes() : Promise.resolve([])]);
    return {
      connected: this.kube.enabled,
      capacity,
      nodes: nodes.map((n) => ({ name: n.metadata.name, cpu: n.status.capacity?.cpu, memory: n.status.capacity?.memory, gpus: n.status.capacity?.['nvidia.com/gpu'] ?? '0' })),
    };
  }

  /** Admin: force a pool reconcile now. */
  @Post('pool/reconcile')
  async reconcile(@CurrentUser() { userId }: AuthUser) {
    this.admin(userId);
    await this.pool.reconcile();
    return this.pool.capacity();
  }

  /** Admin: every VM in the namespace, with its pool labels and NVMesh volumes — pick which ones to adopt. */
  @Get('vms')
  async vms(@CurrentUser() { userId }: AuthUser) {
    this.admin(userId);
    const vms = await this.kube.listVMs('');
    return vms.map((vm) => {
      const spec = vm.spec.template as { spec?: { volumes?: { name: string; persistentVolumeClaim?: { claimName: string }; dataVolume?: { name: string } }[] } } | undefined;
      return {
        name: vm.metadata.name,
        status: vm.status?.printableStatus,
        inPool: vm.metadata.labels?.[LABEL.pool] === 'gaming',
        region: vm.metadata.labels?.[LABEL.region],
        tier: vm.metadata.labels?.[LABEL.tier],
        publicIp: vm.metadata.annotations?.[PUBLIC_IP_ANNOTATION],
        leasedBy: vm.metadata.annotations?.[ANN.user],
        instancetype: vm.spec.instancetype?.name,
        volumes: spec?.spec?.volumes?.map((v) => v.persistentVolumeClaim?.claimName ?? v.dataVolume?.name ?? v.name),
      };
    });
  }

  /** Admin: add an existing VM to the pool (labels only — disks and installed games untouched). */
  @Post('pool/adopt')
  adopt(@CurrentUser() { userId }: AuthUser, @Body() dto: AdoptDto) {
    this.admin(userId);
    return this.pool.adopt(dto.name, dto.region, dto.tier, dto.publicIp);
  }

  /** Admin: take a VM out of the pool. */
  @Post('pool/remove')
  async remove(@CurrentUser() { userId }: AuthUser, @Body() dto: VerifyNameDto) {
    this.admin(userId);
    await this.pool.unadopt(dto.name);
    return { ok: true };
  }

  /**
   * Rig → API: what's installed on the NVMesh game library (deploy/agent/nimbuz-library.ps1).
   * Signed with header `X-Nimbus-Signature: sha256=<hex HMAC of raw body>` using INVENTORY_SECRET.
   */
  @Public()
  @Post('inventory')
  @HttpCode(200)
  async inventory(@Req() req: RawBodyRequest<Request>, @Headers('x-nimbus-signature') signature?: string) {
    await this.signed(req, signature, 'inventory');
    return this.inventoryService.ingest(req.body);
  }

  /** Admin: fetch installed games from every configured rig now (normally runs in the background on a timer). */
  @Post('inventory/refresh')
  @HttpCode(200)
  async refreshInventory(@CurrentUser() { userId }: AuthUser) {
    this.admin(userId);
    if (!this.puller.enabled) return { enabled: false, hint: 'Set INVENTORY_PULL_TARGETS, or install the agent on the machine (nimbuz-library.ps1 -Action Install)' };
    return { enabled: true, results: await this.puller.pullAll() };
  }

  /** Admin: the game library, its last scans, and what a person should look at (unclear matches, games that can't start). */
  @Get('inventory')
  async reports(@CurrentUser() { userId }: AuthUser) {
    this.admin(userId);
    return { ...(await this.inventoryService.overview()), backgroundFetch: { enabled: this.puller.enabled, last: this.puller.last } };
  }

  /** Admin: say which game an installed copy is. Stays that way, whatever later scans find. */
  @Post('inventory/:id/game')
  @HttpCode(200)
  assignGame(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto: AssignGameDto) {
    this.admin(userId);
    return this.inventoryService.assign(id, dto.game ?? null);
  }

  /** Admin: is email working? Transport, queue counts, last sent mail and recent errors. */
  @Get('mail/status')
  mailStatus(@CurrentUser() { userId }: AuthUser) {
    this.admin(userId);
    return this.mail.status();
  }

  /** Admin: send a test email (goes through the outbox like a real receipt). */
  @Post('mail/test')
  @HttpCode(200)
  async mailTest(@CurrentUser() { userId }: AuthUser, @Body() dto: MailTestDto) {
    this.admin(userId);
    const key = `test:${Date.now()}`;
    await this.mail.sendOnce(key, { to: dto.to, subject: 'Nimbus test email', html: '<p>If you can read this, Nimbus email delivery is working.</p>', text: 'If you can read this, Nimbus email delivery is working.' });
    return { key, status: await this.mail.status() };
  }

  /**
   * Lets a stream program that doesn't hold the secret check a pass. Good only for the player and machine of a session
   * that is running now. Every other pass is counted and written down as tampering, with the reason and never the pass.
   */
  @Public()
  @Post('stream/verify')
  async verify(@Req() req: Request, @Body() dto: VerifyTokenDto) {
    const claims = await this.passes.check(dto.token, req.ip);
    return { valid: !!claims, claims };
  }

  /**
   * Rig → API, every 15 s: CPU, GPU, the game that runs, a crash (deploy/agent/report-health.ps1). Signed like the
   * inventory. It only measures: nothing is started or stopped because of it.
   */
  @Public()
  @Post('rigs/report')
  @HttpCode(200)
  async report(@Req() req: RawBodyRequest<Request>, @Headers('x-nimbus-signature') signature: string | undefined, @Body() dto: RigReportDto) {
    await this.signed(req, signature, 'rig_report');
    return this.rigReports.ingest(dto);
  }

  /**
   * Rig → API, every few seconds: what it sees of the game it opened, and its next order (deploy/agent/nimbuz-library.ps1).
   * Orders come from the database only; the machine checks them against its launcher's own records before it acts.
   */
  @Public()
  @Throttle({ default: { limit: 60_000, ttl: 60_000 } }) // one stream manager asks for every PC somebody plays on
  @Post('rigs/launch')
  @HttpCode(200)
  async launch(@Req() req: RawBodyRequest<Request>, @Headers('x-nimbus-signature') signature: string | undefined, @Body() dto: RigSyncDto) {
    await this.signed(req, signature, 'rig_launch');
    return this.launches.sync(dto.vm, dto.launch ?? null, dto.clean ?? null);
  }

  /** Stream manager → API, every few seconds: the PCs there are. Answers when the library changed: older PCs have to start again to see it. */
  @Public()
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @Post('rigs/pool')
  @HttpCode(200)
  async managed(@Req() req: RawBodyRequest<Request>, @Headers('x-nimbus-signature') signature: string | undefined, @Body() dto: ManagedPcsDto) {
    await this.signed(req, signature, 'rig_pool');
    if (this.rigs.provider !== 'managed') throw new ConflictException('RIG_SOURCE is not stream-manager');
    const { busy } = await this.rigs.take(dto.pcs, this.config.get<string>('RIG_REGION') ?? 'mumbai');
    return { busy, libraryChangedAt: await this.launches.libraryChangedAt() };
  }

  /** Stream manager → API: `rigs/launch` for all its empty PCs in one question. */
  @Public()
  @Throttle({ default: { limit: 1200, ttl: 60_000 } })
  @Post('rigs/launch-many')
  @HttpCode(200)
  async launchMany(@Req() req: RawBodyRequest<Request>, @Headers('x-nimbus-signature') signature: string | undefined, @Body() dto: RigNamesDto) {
    await this.signed(req, signature, 'rig_launch');
    return { answers: await this.launches.syncMany(dto.vms) };
  }

  /** Rig → API, once after each start: what it has to set up before it takes a player. */
  @Public()
  @Throttle({ default: { limit: 1200, ttl: 60_000 } })
  @Post('rigs/setup')
  @HttpCode(200)
  async setup(@Req() req: RawBodyRequest<Request>, @Headers('x-nimbus-signature') signature: string | undefined, @Body() dto: RigSetupDto) {
    await this.signed(req, signature, 'rig_setup');
    return { ...(await this.launches.setup(dto.vm, dto.ip)), passSecret: this.tokens.ownSecret(dto.vm) };
  }

  private async signed(req: RawBodyRequest<Request>, signature: string | undefined, what: string) {
    try {
      this.inventoryService.verify(req.rawBody, signature);
    } catch (e) {
      await this.events.suspicious({ type: 'tamper.bad_signature', userId: null, reason: what }, req.ip);
      throw e;
    }
  }
}

@Global()
@Module({
  controllers: [InfraController],
  providers: [KubeService, VmPoolService, RigsService, StreamTokenService, InventoryService, InventoryPullerService, RigReportService, LaunchService, StreamPassService, StreamGatewayService, PcLoadService],
  exports: [KubeService, VmPoolService, RigsService, StreamTokenService, LaunchService],
})
export class InfraModule {}
