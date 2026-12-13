import { Module } from '@nestjs/common';
import { IpGeolocationModule } from '../ip-geolocation/ip-geolocation.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { DataAdapterService } from './data-adapter.service';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [WorkspacesModule, StorageModule, IpGeolocationModule],
  providers: [DataAdapterService],
  exports: [DataAdapterService],
})
export class DataAdapterModule {}
