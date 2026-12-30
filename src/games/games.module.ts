import { Global, Module } from '@nestjs/common';
import { GamesController } from './games.controller';
import { GamesService } from './games.service';
import { RawgService } from './rawg.service';
import { SteamStoreService } from './steam-store.service';

@Global()
@Module({ controllers: [GamesController], providers: [GamesService, RawgService, SteamStoreService], exports: [GamesService] })
export class GamesModule {}
