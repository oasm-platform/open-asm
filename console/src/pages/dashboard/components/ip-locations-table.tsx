import { countryName, useT } from '@/lib/i18n-dictionary';
import type { IpLocationData } from '@/hooks/useIpLocationData';
import CountryFlag from '@/components/common/country-flag';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { countryAssetsSearch } from '../country-assets-search';

interface IpLocationsTableProps {
  data: IpLocationData[];
  totalIps: number;
}

export default function IpLocationsTable({
  data,
  totalIps,
}: IpLocationsTableProps) {
  const t = useT();
  const sortedData = useMemo(() => {
    return [...data].sort((a, b) => b.ipCount - a.ipCount);
  }, [data]);

  const formatCount = (count: number) => {
    if (count >= 1000) {
      return `${(count / 1000).toFixed(1)}K`;
    }
    return count.toString();
  };

  return (
    <div className="flex flex-col h-full border p-3 rounded-2xl">
      <div className="flex-1 overflow-auto">
        <table className="w-full text-sm">
          <tbody>
            {sortedData.map((item) => (
              <tr
                key={item.countryCode}
                className="transition-colors hover:bg-muted/50"
              >
                {/* Links (not a row click) so the country opens in a new tab too */}
                <td>
                  <Link
                    to="/assets"
                    search={countryAssetsSearch(item.countryCode)}
                    className="flex items-center gap-2 px-4 py-3"
                  >
                    <CountryFlag code={item.countryCode} />
                    <span className="font-medium">
                      {countryName(item.countryCode, item.country)}
                    </span>
                  </Link>
                </td>
                <td>
                  <Link
                    to="/assets"
                    search={countryAssetsSearch(item.countryCode)}
                    tabIndex={-1}
                    aria-hidden
                    className="block px-4 py-3 text-right"
                  >
                    <span className="text-sm text-muted-foreground font-medium">
                      {formatCount(item.ipCount)}
                    </span>
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t font-medium">
              <td className="px-4 py-3">{t('dashboard.locations.total')}</td>
              <td className="px-4 py-3 text-right">
                <span className="text-sm text-muted-foreground font-medium">
                  {formatCount(totalIps)}
                </span>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
