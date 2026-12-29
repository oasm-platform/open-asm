import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/lib/i18n-dictionary';
import {
  TargetExportField,
  TargetExportFormat,
  targetsControllerExportTargetsToCSV,
  type TargetsControllerExportTargetsToCSVParams,
} from '@/services/apis/gen/queries';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

const ALL_FIELDS = Object.values(TargetExportField);

type TargetFilters = Omit<
  TargetsControllerExportTargetsToCSVParams,
  'format' | 'fields'
>;

/** The spec has no type for the file response, so the blob is pinned here. */
const fetchExport = (params: TargetsControllerExportTargetsToCSVParams) =>
  targetsControllerExportTargetsToCSV(params, {
    responseType: 'blob',
  }) as unknown as Promise<Blob>;

function saveFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Export button of the target list, with a dialog to pick the format, the
 * fields and whether the filters of the list apply.
 */
export function ExportTargetsDialog({
  filters,
  total,
}: {
  /** Filters now set on the list. */
  filters: TargetFilters;
  /** Targets that match them. */
  total: number;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<TargetExportFormat>(
    TargetExportFormat.csv,
  );
  const [fields, setFields] = useState<TargetExportField[]>(ALL_FIELDS);
  const [useFilters, setUseFilters] = useState(true);
  const [isExporting, setIsExporting] = useState(false);

  const hasFilters = Object.values(filters).some(Boolean);
  const isList = format === TargetExportFormat.txt;

  const toggleField = (field: TargetExportField, checked: boolean) =>
    // Filtering ALL_FIELDS keeps the columns in their fixed order.
    setFields((current) =>
      ALL_FIELDS.filter((item) =>
        item === field ? checked : current.includes(item),
      ),
    );

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const blob = await fetchExport({
        ...(useFilters ? filters : {}),
        format,
        ...(isList ? {} : { fields }),
      });
      saveFile(
        blob,
        `targets-${new Date().toISOString().slice(0, 10)}.${format}`,
      );
      toast.success(t('components.export.completed'));
      setOpen(false);
    } catch {
      toast.error(t('components.export.failed'), {
        description: t('components.export.tryAgain'),
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <Download className="size-4" />
          {t('common.export')}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('targets.export.title')}</DialogTitle>
          <DialogDescription>
            {t('targets.export.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Label id="export-format">{t('targets.export.format')}</Label>
          <RadioGroup
            aria-labelledby="export-format"
            className="flex flex-wrap gap-4"
            value={format}
            onValueChange={(value) => setFormat(value as TargetExportFormat)}
          >
            {Object.values(TargetExportFormat).map((value) => (
              <Label key={value} className="font-normal">
                <RadioGroupItem value={value} />
                {value === TargetExportFormat.txt
                  ? t('targets.export.formatTxt')
                  : value.toUpperCase()}
              </Label>
            ))}
          </RadioGroup>
        </div>

        {isList ? (
          <p className="text-sm text-muted-foreground">
            {t('targets.export.txtHint')}
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>{t('targets.export.fields')}</Label>
              <Button
                variant="ghost"
                size="sm"
                className="h-7"
                onClick={() =>
                  setFields(fields.length === ALL_FIELDS.length ? [] : ALL_FIELDS)
                }
              >
                {fields.length === ALL_FIELDS.length
                  ? t('targets.export.selectNone')
                  : t('targets.export.selectAll')}
              </Button>
            </div>
            {/* The names as they appear in the file, so not translated. */}
            <div className="grid gap-2 rounded-md border p-3 sm:grid-cols-2">
              {ALL_FIELDS.map((field) => (
                <Label key={field} className="font-mono text-xs font-normal">
                  <Checkbox
                    checked={fields.includes(field)}
                    onCheckedChange={(checked) =>
                      toggleField(field, checked === true)
                    }
                  />
                  {field}
                </Label>
              ))}
            </div>
          </div>
        )}

        {hasFilters && (
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <Label htmlFor="export-use-filters">
                {t('targets.export.useFilters')}
              </Label>
              <p className="text-sm text-muted-foreground">
                {t('targets.export.useFiltersHint', {
                  targets: t('targets.bulk.count', { count: total }),
                })}
              </p>
            </div>
            <Switch
              id="export-use-filters"
              checked={useFilters}
              onCheckedChange={setUseFilters}
            />
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            onClick={() => void handleExport()}
            disabled={isExporting || (!isList && fields.length === 0)}
          >
            {isExporting
              ? t('components.export.exporting')
              : t('common.export')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
