import { t as translate, useT } from '@/lib/i18n-dictionary';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Plus, X } from 'lucide-react';
import type { ComponentType } from 'react';
import { optionLabel } from '../schema-i18n';

/** A single JSON-schema property as authored by the integration backends. */
export interface SchemaProperty {
  type?: string;
  format?: string;
  description?: string;
  title?: string;
  const?: string;
  enum?: unknown[];
  'ui:widget'?: string;
  'ui:placeholder'?: string;
  'ui:text-color'?: string;
  'ui:form:group'?: string;
  'ui:visibleWhen'?: { field: string; equals: unknown | unknown[] };
  /** Only shown while this capability is enabled (multi-capability apps). */
  'ui:capability'?: string;
  /** Set once at creation; the form keeps it read-only afterwards. */
  'ui:immutable'?: boolean;
  default?: unknown;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: {
    type?: string;
    [key: string]: unknown;
  };
}

/** What a custom `ui:widget` renderer receives. */
export interface SchemaFieldWidgetProps {
  fieldKey: string;
  prop: SchemaProperty;
  value: unknown;
  onChange: (val: unknown) => void;
}

interface SchemaFieldProps {
  fieldKey: string;
  prop: SchemaProperty;
  value: unknown;
  onChange: (val: unknown) => void;
  /**
   * Renderers for `ui:widget` values the caller owns (e.g. an upload that
   * needs its own API calls). They win over the built-in controls.
   */
  widgets?: Record<string, ComponentType<SchemaFieldWidgetProps>>;
  /** Makes the edit controls read-only (a value that is fixed once saved). */
  disabled?: boolean;
  /** `edit` renders the interactive typed control; `view` renders a read-only value. */
  mode?: 'edit' | 'view';
  autoComplete?: string;
  /**
   * Parent-computed visibility. `ui:visibleWhen` is deliberately NOT evaluated
   * here so grouping and required-validation stay in the sheet; the sheet
   * resolves the condition (todo 12) and passes the result down.
   */
  visible?: boolean;
}

function getAutoComplete(key: string, prop: SchemaProperty): string {
  if (prop.format === 'password' || prop['ui:widget'] === 'password') {
    return 'new-password';
  }
  if (prop.format === 'uri' || prop.format === 'url') {
    return 'url';
  }
  return 'off';
}

const humanizeLabel = (value: string) => optionLabel(translate, value);

function getEnumOptions(prop: SchemaProperty): string[] {
  return Array.isArray(prop.enum) ? prop.enum.map((option) => String(option)) : [];
}

/** Read-only value block matching the detail sheet's view styling. */
function ViewValue({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-9 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <span className="text-foreground break-words">{children}</span>
    </div>
  );
}

function renderEdit(
  fieldKey: string,
  prop: SchemaProperty,
  value: unknown,
  onChange: (val: unknown) => void,
  autoCompleteProp?: string,
) {
  const placeholder = prop['ui:placeholder'] ?? '';
  const autoComplete = autoCompleteProp ?? getAutoComplete(fieldKey, prop);
  const enumOptions = getEnumOptions(prop);

  if (prop.type === 'boolean') {
    return (
      <Switch
        name={fieldKey}
        id={fieldKey}
        checked={value === true}
        onCheckedChange={(checked) => onChange(checked)}
      />
    );
  }

  if (enumOptions.length > 0) {
    const selected =
      value === undefined || value === null || value === ''
        ? prop.default
        : value;
    return (
      <Select
        name={fieldKey}
        value={
          selected === undefined || selected === null || selected === ''
            ? undefined
            : String(selected)
        }
        onValueChange={(val) => onChange(val)}
      >
        <SelectTrigger
          id={fieldKey}
          aria-label={prop.title ?? fieldKey}
          className="w-full"
        >
          <SelectValue placeholder={placeholder || translate('integrations.field.selectPlaceholder')} />
        </SelectTrigger>
        <SelectContent>
          {enumOptions.map((option) => (
            <SelectItem key={option} value={option}>
              {humanizeLabel(option)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  if (prop.format === 'password' || prop['ui:widget'] === 'password') {
    return (
      <Input
        type="password"
        name={fieldKey}
        id={fieldKey}
        autoComplete={autoComplete}
        placeholder={placeholder}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  if (prop.format === 'uri' || prop.format === 'url') {
    return (
      <Input
        type="url"
        name={fieldKey}
        id={fieldKey}
        autoComplete={autoComplete}
        placeholder={placeholder || 'https://'}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  if (prop['ui:widget'] === 'textarea') {
    return (
      <Textarea
        name={fieldKey}
        id={fieldKey}
        autoComplete={autoComplete}
        placeholder={placeholder}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
      />
    );
  }

  if (prop.type === 'number' || prop.type === 'integer') {
    return (
      <Input
        type="number"
        name={fieldKey}
        id={fieldKey}
        autoComplete={autoComplete}
        placeholder={placeholder}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  // Array: multi-value string input
  if (prop.type === 'array') {
    return (
      <ArrayField
        fieldKey={fieldKey}
        value={value}
        onChange={onChange}
        autoComplete={autoComplete}
        placeholder={placeholder}
      />
    );
  }

  // Default: text input
  return (
    <Input
      type="text"
      name={fieldKey}
      id={fieldKey}
      autoComplete={autoComplete}
      placeholder={placeholder}
      value={typeof value === 'string' ? value : ''}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function renderView(fieldKey: string, prop: SchemaProperty, value: unknown) {
  if (prop.type === 'boolean') {
    return (
      <div className="flex h-9 items-center rounded-md border bg-muted/30 px-3 py-2">
        <Switch
          name={fieldKey}
          id={fieldKey}
          checked={value === true || value === 'true'}
          disabled
        />
      </div>
    );
  }

  const enumOptions = getEnumOptions(prop);
  if (enumOptions.length > 0) {
    const option = enumOptions.find((candidate) => candidate === String(value));
    // Show the human label, never the raw wire value.
    return (
      <ViewValue>
        {option ? humanizeLabel(option) : String(value ?? '')}
      </ViewValue>
    );
  }

  if (prop.format === 'password' || prop['ui:widget'] === 'password') {
    // Never reveal the raw secret in view mode (U6): mask it client-side even
    // if the backend already masks.
    return <ViewValue>{'****' + String(value).slice(-4)}</ViewValue>;
  }

  return <ViewValue>{String(value ?? '')}</ViewValue>;
}

/**
 * `values.capabilities` holds the enabled capabilities of a multi-capability
 * app; a `ui:capability`-scoped field is hidden while its capability is off.
 * Legacy schemas never set `ui:capability`, so they are unaffected.
 */
export function isPropertyVisible(
  prop: SchemaProperty,
  values: Record<string, unknown>,
): boolean {
  const capability = prop['ui:capability'];
  if (capability) {
    const enabled = values.capabilities;
    if (!Array.isArray(enabled) || !enabled.includes(capability)) return false;
  }
  const condition = prop['ui:visibleWhen'];
  if (!condition) return true;
  const current = values[condition.field];
  return Array.isArray(condition.equals)
    ? condition.equals.includes(current)
    : current === condition.equals;
}

/**
 * Single source of truth for rendering an integration schema property.
 *
 * Grouping (`ui:form:group`) is layout-only: grouped fields go through this same
 * typed renderer, so a grouped non-boolean field renders its real input instead
 * of being forced into a Switch.
 */
export function SchemaField({
  fieldKey,
  prop,
  value,
  onChange,
  mode = 'edit',
  autoComplete,
  visible = true,
  disabled = false,
  widgets,
}: SchemaFieldProps) {
  if (!visible) return null;

  if (mode === 'view') return renderView(fieldKey, prop, value);

  const widgetName = prop['ui:widget'];
  const Widget = widgetName ? widgets?.[widgetName] : undefined;
  const control = Widget ? (
    <Widget
      fieldKey={fieldKey}
      prop={prop}
      value={value}
      onChange={onChange}
    />
  ) : (
    renderEdit(fieldKey, prop, value, onChange, autoComplete)
  );

  // A disabled fieldset turns every control inside it read-only at once
  return disabled ? (
    <fieldset disabled className="contents">
      {control}
    </fieldset>
  ) : (
    control
  );
}

/** Multi-value string input for array-typed fields. */
function ArrayField({
  fieldKey,
  value,
  onChange,
  autoComplete,
  placeholder,
}: {
  fieldKey: string;
  value: unknown;
  onChange: (val: unknown) => void;
  autoComplete: string;
  placeholder: string;
}) {
  const t = useT();
  const items: string[] =
    Array.isArray(value) && value.length > 0
      ? (value as string[])
      : [''];

  const handleItemChange = (index: number, newValue: string) => {
    const next = [...items];
    next[index] = newValue;
    onChange(next);
  };

  const addItem = () => {
    onChange([...items, '']);
  };

  const removeItem = (index: number) => {
    if (items.length <= 1) return;
    const next = items.filter((_, i) => i !== index);
    onChange(next);
  };

  return (
    <div className="space-y-2">
      {items.map((item, index) => (
        <div key={index} className="relative">
          <Input
            type="text"
            name={`${fieldKey}[${index}]`}
            id={`${fieldKey}[${index}]`}
            autoComplete={autoComplete}
            placeholder={placeholder}
            value={item}
            onChange={(e) => handleItemChange(index, e.target.value)}
            className="w-full pr-9"
          />
          {items.length > 1 && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => removeItem(index)}
              aria-label={t('integrations.field.removeItem', {
                field: fieldKey,
                index: index + 1,
              })}
              className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-destructive"
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={addItem}
        className="w-full"
      >
        <Plus className="size-4" />
        {t('common.add')}
      </Button>
    </div>
  );
}
