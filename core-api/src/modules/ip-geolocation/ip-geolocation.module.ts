import { BullMQName } from '@/common/enums/enum';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { GEO_LOOKUP_PROVIDER, IP_GEOLOCATION_REPOSITORY } from './domain/ports';
import { DbipGeoLookupProvider } from './infrastructure/dbip-geo-lookup.provider';
import { TypeOrmIpGeolocationRepository } from './infrastructure/typeorm-ip-geolocation.repository';
import { IpGeolocationSweepCron } from './ip-geolocation-sweep.cron';
import { IpGeolocationService } from './ip-geolocation.service';
import { IpGeolocationProcessor } from './processors/ip-geolocation.processor';

@Module({
  imports: [BullModule.registerQueue({ name: BullMQName.IP_GEOLOCATION })],
  providers: [
    IpGeolocationService,
    IpGeolocationProcessor,
    IpGeolocationSweepCron,
    { provide: IP_GEOLOCATION_REPOSITORY, useClass: TypeOrmIpGeolocationRepository },
    { provide: GEO_LOOKUP_PROVIDER, useClass: DbipGeoLookupProvider },
  ],
  exports: [IpGeolocationService],
})
export class IpGeolocationModule {}
