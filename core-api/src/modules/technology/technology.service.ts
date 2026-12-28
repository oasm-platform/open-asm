import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { readdir, readFile } from 'fs/promises';
import * as path from 'path';
import { TECHNOLOGY_ICONS_PATH } from '../../common/constants/app.constants';
import {
  CategoryInfoDTO,
  TechnologyDetailDTO,
} from './dto/technology-detail.dto';

/**
 * Looks detected technologies up in the webappanalyzer catalogue shipped with
 * the API (`resources/webappanalyzer`, refreshed by `task sync:catalogue`), so
 * nothing is fetched at runtime.
 */
@Injectable()
export class TechnologyService implements OnModuleInit {
  private readonly logger = new Logger(TechnologyService.name);
  private readonly catalogueDirectory = path.resolve(
    process.cwd(),
    'resources',
    'webappanalyzer',
  );
  private technologies = new Map<string, TechnologyDetailDTO>();
  private cpes: { technology: string; cpe: string }[] = [];

  async onModuleInit(): Promise<void> {
    try {
      this.technologies = await this.loadCatalogue();
      this.logger.log(`Loaded ${this.technologies.size} technologies`);
    } catch (error) {
      // Technologies are decoration: the API still boots without them.
      this.logger.error(
        `Cannot load the technology catalogue from ${this.catalogueDirectory}:`,
        error,
      );
    }
  }

  /**
   * Full information for each technology name, in input order. Names may carry
   * a `:version` suffix, which the catalogue is not keyed by. An unknown name
   * gives an empty DTO.
   */
  enrichTechnologies(techNames: string[]): Promise<TechnologyDetailDTO[]> {
    return Promise.resolve(
      techNames.map((techName) => ({
        ...(this.technologies.get(techName.split(':')[0]) ??
          new TechnologyDetailDTO()),
      })),
    );
  }

  /** The CPE names the catalogue gives; empty when it could not be read. */
  cpeNames(): { technology: string; cpe: string }[] {
    return this.cpes;
  }

  private async readJson<T>(file: string): Promise<T> {
    return JSON.parse(
      await readFile(path.join(this.catalogueDirectory, file), 'utf-8'),
    ) as T;
  }

  private async loadCatalogue(): Promise<Map<string, TechnologyDetailDTO>> {
    const { commit } = await this.readJson<{ commit: string }>('SOURCE.json');
    // Changes with the catalogue, so browsers drop their cached icons.
    const version = commit.slice(0, 12);
    const categories = new Map(
      Object.entries(
        await this.readJson<Record<string, CategoryInfoDTO>>('categories.json'),
      ),
    );

    const technologies = new Map<string, TechnologyDetailDTO>();
    const cpes: { technology: string; cpe: string }[] = [];
    const files = await readdir(
      path.join(this.catalogueDirectory, 'technologies'),
    );
    for (const file of files.sort()) {
      const entries = await this.readJson<Record<string, TechnologyDetailDTO & { cpe?: string }>>(
        path.join('technologies', file),
      );
      for (const [name, data] of Object.entries(entries)) {
        const found = (data.cats ?? []).flatMap(
          (id) => categories.get(String(id)) ?? [],
        );
        if (data.cpe) cpes.push({ technology: name, cpe: data.cpe });
        // Only what is displayed: the detection patterns stay on disk.
        technologies.set(name, {
          name,
          cats: data.cats,
          description: data.description,
          icon: data.icon,
          website: data.website,
          pricing: data.pricing,
          oss: data.oss,
          saas: data.saas,
          implies: data.implies,
          categories: found,
          categoryNames: found.map((category) => category.name),
          iconUrl: data.icon
            ? `${TECHNOLOGY_ICONS_PATH}${encodeURIComponent(data.icon)}?v=${version}`
            : '',
        });
      }
    }
    this.cpes = cpes;
    return technologies;
  }
}
