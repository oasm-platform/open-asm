import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FilterBuilder } from './filter-builder';
import type { FilterFieldConfig } from './filter-model';

const noSuggest = () => ({ options: [], isFetching: false });
const fields: FilterFieldConfig[] = [
  { key: 'host', label: 'Host', operators: ['eq', 'contains'], useSuggestions: noSuggest },
  { key: 'port', label: 'Port', operators: ['eq', 'in'], useSuggestions: noSuggest },
];

describe('FilterBuilder', () => {
  it('builds host = a AND (… OR …) and applies it', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterBuilder fields={fields} value={undefined} onApply={onApply} onCancel={() => {}} />);

    const apply = screen.getByRole('button', { name: 'Apply' });
    expect(apply).toBeDisabled(); // blank first row

    await user.type(screen.getAllByLabelText('Value')[0], 'a{Enter}');
    await user.click(screen.getByRole('button', { name: 'Add filter' }));
    await user.type(screen.getAllByLabelText('Value')[1], 'b{Enter}');
    await user.click(screen.getByRole('button', { name: 'Add filter' }));
    await user.type(screen.getAllByLabelText('Value')[2], 'c{Enter}');
    await user.click(screen.getAllByRole('button', { name: 'Group with row above' })[2]); // groups rows 2 and 3

    await user.click(apply);
    expect(onApply).toHaveBeenCalledWith({
      logic: 'and',
      items: [
        { field: 'host', op: 'eq', value: 'a' },
        { logic: 'or', conditions: [{ field: 'host', op: 'eq', value: 'b' }, { field: 'host', op: 'eq', value: 'c' }] },
      ],
    });
  });

  it('Clear all applies undefined, Cancel applies nothing', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onCancel = vi.fn();
    render(<FilterBuilder fields={fields} value={{ logic: 'and', items: [{ field: 'host', op: 'eq', value: 'a' }] }} onApply={onApply} onCancel={onCancel} />);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(onApply).toHaveBeenCalledWith(undefined);
  });

  it('keeps value text in sync after removing a row', async () => {
    const user = userEvent.setup();
    const value = { logic: 'and' as const, items: [{ field: 'host', op: 'eq' as const, value: 'a' }, { field: 'host', op: 'eq' as const, value: 'b' }] };
    render(<FilterBuilder fields={fields} value={value} onApply={() => {}} onCancel={() => {}} />);
    await user.click(screen.getAllByRole('button', { name: 'Remove filter' })[0]);
    expect(screen.getAllByLabelText('Value')).toHaveLength(1);
    expect(screen.getByLabelText('Value')).toHaveValue('b');
  });

  it('Enter applies a valid draft', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterBuilder fields={fields} value={undefined} onApply={onApply} onCancel={() => {}} />);
    await user.type(screen.getByLabelText('Value'), 'a{Enter}');
    expect(onApply).toHaveBeenCalledWith({ logic: 'and', items: [{ field: 'host', op: 'eq', value: 'a' }] });
  });

  it('trims scalar values on Apply', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterBuilder fields={fields} value={undefined} onApply={onApply} onCancel={() => {}} />);
    await user.type(screen.getByLabelText('Value'), '  a  ');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onApply).toHaveBeenCalledWith({ logic: 'and', items: [{ field: 'host', op: 'eq', value: 'a' }] });
  });

  it('keeps unconfirmed list text typed before Apply', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const value = { logic: 'and' as const, items: [{ field: 'port', op: 'in' as const, value: ['443'] }] };
    render(<FilterBuilder fields={fields} value={value} onApply={onApply} onCancel={() => {}} />);
    await user.type(screen.getByLabelText('Value'), '80');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onApply).toHaveBeenCalledWith({ logic: 'and', items: [{ field: 'port', op: 'in', value: ['443', '80'] }] });
  });

  it('flat mode: no groups or OR, each field used once', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterBuilder fields={fields} value={undefined} onApply={onApply} onCancel={() => {}} flat />);

    await user.type(screen.getByLabelText('Value'), 'a{Enter}');
    const add = screen.getByRole('button', { name: 'Add filter' });
    await user.click(add); // next unused field: port
    expect(add).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Group with row above' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Toggle/ })).toBeNull();

    await user.type(screen.getAllByLabelText('Value')[1], '443');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onApply).toHaveBeenCalledWith({
      logic: 'and',
      items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'port', op: 'eq', value: '443' }],
    });
  });
});

describe('FilterBuilder row identity', () => {
  const listValue = (...ports: string[]) => ({ logic: 'and' as const, items: ports.map((port) => ({ field: 'port', op: 'in' as const, value: [port] })) });

  it('keeps unconfirmed list text with its own row when an earlier row is removed', () => {
    render(<FilterBuilder fields={fields} value={listValue('80', '443')} onApply={() => {}} onCancel={() => {}} />);
    const [first] = screen.getAllByLabelText('Value');
    fireEvent.change(first, { target: { value: '8080' } }); // typed into row 1, never confirmed
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove filter' })[0]);

    const remaining = screen.getAllByLabelText('Value');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toHaveValue(''); // row 2's own (empty) text, not row 1's
    expect(screen.getByText('443')).toBeInTheDocument();
    expect(screen.queryByText('80')).toBeNull();
  });

  it('keeps list text with its row when a row inside a group is removed', () => {
    const value = {
      logic: 'and' as const,
      items: [
        { logic: 'or' as const, conditions: [{ field: 'port', op: 'in' as const, value: ['1'] }, { field: 'port', op: 'in' as const, value: ['2'] }, { field: 'port', op: 'in' as const, value: ['3'] }] },
      ],
    };
    render(<FilterBuilder fields={fields} value={value} onApply={() => {}} onCancel={() => {}} />);
    fireEvent.change(screen.getAllByLabelText('Value')[0], { target: { value: 'typed-in-one' } });
    fireEvent.change(screen.getAllByLabelText('Value')[2], { target: { value: 'typed-in-three' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove filter' })[0]);

    const inputs = screen.getAllByLabelText('Value');
    expect(inputs.map((i) => (i as HTMLInputElement).value)).toEqual(['', 'typed-in-three']);
  });

  it('applies the tree without the client-side ids', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterBuilder fields={fields} value={listValue('80', '443')} onApply={onApply} onCancel={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onApply.mock.calls[0][0])).toBe(
      JSON.stringify({ logic: 'and', items: [{ field: 'port', op: 'in', value: ['80'] }, { field: 'port', op: 'in', value: ['443'] }] }),
    );
  });

  it('labels each group for assistive technology', () => {
    const value = {
      logic: 'and' as const,
      items: [
        { field: 'host', op: 'eq' as const, value: 'a' },
        { logic: 'or' as const, conditions: [{ field: 'host', op: 'eq' as const, value: 'b' }, { field: 'host', op: 'eq' as const, value: 'c' }] },
      ],
    };
    render(<FilterBuilder fields={fields} value={value} onApply={() => {}} onCancel={() => {}} />);
    const group = screen.getByRole('group', { name: 'Condition group 1' });
    expect(within(group).getAllByLabelText('Value')).toHaveLength(2);
  });
});

describe('FilterBuilder extra validation', () => {
  const two = { logic: 'and' as const, items: [{ field: 'host', op: 'eq' as const, value: 'a' }, { field: 'host', op: 'eq' as const, value: 'b' }] };
  const tooMany = (draft: { items: unknown[] }) => (draft.items.length > 1 ? 'Too many rows for this page' : null);

  it('shows the validate error inline, disables Apply live and does not apply on Enter', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterBuilder fields={fields} value={two} onApply={onApply} onCancel={() => {}} validate={tooMany} />);

    expect(screen.getByRole('alert')).toHaveTextContent('Too many rows for this page');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await user.type(screen.getAllByLabelText('Value')[0], '{Enter}');
    expect(onApply).not.toHaveBeenCalled();

    await user.click(screen.getAllByRole('button', { name: 'Remove filter' })[1]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it('sees the live draft, trimmed values excluded', async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    render(
      <FilterBuilder fields={fields} value={undefined} onApply={() => {}} onCancel={() => {}}
        validate={(draft) => { seen.push(JSON.stringify(draft.items)); return null; }} />,
    );
    await user.type(screen.getByLabelText('Value'), 'a');
    expect(seen[seen.length - 1]).toContain('"value":"a"');
  });

  it('names what Clear all clears when the caller says so', () => {
    render(<FilterBuilder fields={fields} value={two} onApply={() => {}} onCancel={() => {}} clearLabel="Remove advanced filter" />);
    expect(screen.getByRole('button', { name: 'Remove advanced filter' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
  });

  it('explains a list value that fails validation even when the entry box is empty', () => {
    const portField: FilterFieldConfig = { ...fields[1], validate: (v) => (/^\d+$/.test(v) ? null : 'Port must be a number') };
    render(<FilterBuilder fields={[fields[0], portField]} value={{ logic: 'and', items: [{ field: 'port', op: 'in', value: ['80x'] }] }} onApply={() => {}} onCancel={() => {}} />);
    expect(screen.getByLabelText('Value')).toHaveValue('');
    expect(screen.getByText('Port must be a number')).toBeInTheDocument();
    expect(screen.getByLabelText('Value')).toHaveAttribute('aria-invalid', 'true');
  });
});
