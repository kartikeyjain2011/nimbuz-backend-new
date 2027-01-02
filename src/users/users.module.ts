import { Global, Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ClerkMessages } from './clerk-messages.service';
import { LoginsInterceptor } from './logins.interceptor';
import { UsersService } from './users.service';

@Global()
@Module({ controllers: [UsersController], providers: [UsersService, ClerkMessages, { provide: APP_INTERCEPTOR, useClass: LoginsInterceptor }], exports: [UsersService] })
export class UsersModule {}
