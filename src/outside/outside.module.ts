import { Global, Module } from '@nestjs/common';
import { Inbox } from './inbox.service';
import { ServiceChecks } from './service-checks';

/** Everything about services that aren't ours: their messages, and the regular look at whether our books and theirs agree. */
@Global()
@Module({ providers: [Inbox, ServiceChecks], exports: [Inbox, ServiceChecks] })
export class OutsideModule {}
