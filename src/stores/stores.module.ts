import { BadRequestException, Body, Controller, Delete, Get, Global, HttpCode, Module, Param, ParseEnumPipe, Post, Query } from '@nestjs/common';
import { GameLauncher } from '@prisma/client';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, type AuthUser } from '../auth/auth';
import { StoresService } from './stores.service';

class FinishLinkDto {
  /** everything Steam put in the address when it sent the player back */
  @IsObject() answer!: Record<string, unknown>;
}

class OwnershipQuery {
  @IsString() @MaxLength(200) game!: string;
  @IsOptional() @IsString() @MaxLength(40) launcher?: string;
  /** 1 = ask the store again now */
  @IsOptional() @IsString() @MaxLength(1) again?: string;
}

@ApiTags('stores')
@ApiBearerAuth()
@Controller('stores')
export class StoresController {
  constructor(private readonly stores: StoresService) {}

  @Get()
  mine(@CurrentUser() { userId }: AuthUser) {
    return this.stores.mine(userId);
  }

  /** Before joining the line: does the player own the game with this launcher? */
  @Get('ownership')
  ownership(@CurrentUser() { userId }: AuthUser, @Query() q: OwnershipQuery) {
    return this.stores.check(userId, q.game, q.launcher, q.again === '1');
  }

  @Post('steam/link')
  @HttpCode(200)
  link(@CurrentUser() { userId }: AuthUser) {
    return this.stores.linkUrl(userId);
  }

  @Post('steam/finish')
  @HttpCode(200)
  finish(@CurrentUser() { userId }: AuthUser, @Body() dto: FinishLinkDto) {
    const said = Object.entries(dto.answer).filter((e): e is [string, string] => typeof e[1] === 'string' && e[0].startsWith('openid.') && e[1].length < 2000);
    if (!said.length || said.length > 30) throw new BadRequestException({ code: 'LINK_FAILED', message: 'Nothing came back from Steam. Please try again.' });
    return this.stores.finishLink(userId, Object.fromEntries(said));
  }

  /** our games this player is known to own */
  @Get('owned')
  owned(@CurrentUser() { userId }: AuthUser) {
    return this.stores.owned(userId);
  }

  @Delete(':store')
  unlink(@CurrentUser() { userId }: AuthUser, @Param('store', new ParseEnumPipe(GameLauncher)) store: GameLauncher) {
    return this.stores.unlink(userId, store);
  }
}

@Global()
@Module({ controllers: [StoresController], providers: [StoresService], exports: [StoresService] })
export class StoresModule {}
