import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterFieldConfig } from './filter-model';
import { ValueInput } from './value-input';

// jsdom has no ResizeObserver; cmdk's list measures itself with one.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const options = ['alpha', 'beta', 'gamma'].map((value) => ({ value, label: value }));
const field: FilterFieldConfig = { key: 'host', label: 'Host', operators: ['eq', 'in'], useSuggestions: () => ({ options, isFetching: false }) };

function Harness({ op = 'eq', onChange, error = null }: { op?: FilterCondition['op']; onChange: (v: string | string[]) => void; error?: string | null }) {
  const [condition, setCondition] = useState<FilterCondition>({ field: 'host', op, value: op === 'in' ? [] : '' });
  return (
    <ValueInput
      field={field}
      condition={condition}
      error={error}
      onChange={(value) => {
        onChange(value);
        setCondition({ ...condition, value });
      }}
    />
  );
}

const combobox = () => screen.getByRole('combobox', { name: 'Value' });

describe('ValueInput suggestions', () => {
  it('is a combobox that owns the suggestion list it opens', async () => {
    const user = userEvent.setup();
    render(<Harness onChange={() => {}} />);
    expect(combobox()).toHaveAttribute('aria-expanded', 'false');

    await user.click(combobox());
    const listbox = await screen.findByRole('listbox');
    expect(combobox()).toHaveAttribute('aria-expanded', 'true');
    expect(combobox()).toHaveAttribute('aria-autocomplete', 'list');
    expect(combobox().getAttribute('aria-controls')).toBe(listbox.id);
  });

  it('moves through the suggestions with the arrows and picks the highlighted one with Enter', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.click(combobox());
    await screen.findByRole('listbox');
    expect(combobox()).not.toHaveAttribute('aria-activedescendant'); // nothing highlighted until an arrow is pressed

    await user.keyboard('{ArrowDown}');
    const active = () => document.getElementById(combobox().getAttribute('aria-activedescendant') ?? '');
    await waitFor(() => expect(active()).toHaveTextContent('alpha'));
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(active()).toHaveTextContent('beta'));
    await user.keyboard('{ArrowUp}{ArrowDown}{ArrowDown}');
    await waitFor(() => expect(active()).toHaveTextContent('gamma'));
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(active()).toHaveTextContent('beta'));

    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('beta');
    await waitFor(() => expect(combobox()).toHaveAttribute('aria-expanded', 'false'));
    expect(combobox()).toHaveFocus();
  });

  it('ArrowUp from the input lands on the last suggestion', async () => {
    const user = userEvent.setup();
    render(<Harness onChange={() => {}} />);
    await user.click(combobox());
    await screen.findByRole('listbox');
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(document.getElementById(combobox().getAttribute('aria-activedescendant') ?? '')).toHaveTextContent('gamma'));
  });

  it('commits the typed text on Enter when no suggestion was highlighted', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.type(combobox(), 'my-host{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('my-host');
    expect(combobox()).toHaveValue('my-host');
  });

  it('closes the list with Escape and reopens it with ArrowDown', async () => {
    const user = userEvent.setup();
    render(<Harness onChange={() => {}} />);
    await user.click(combobox());
    await screen.findByRole('listbox');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(combobox()).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard('{ArrowDown}');
    expect(await screen.findByRole('listbox')).toBeInTheDocument();
  });

  it('adds a list value with the keyboard and keeps the entry box for the next one', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness op="in" onChange={onChange} />);
    await user.click(combobox());
    await screen.findByRole('listbox');
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(['beta']);
    expect(combobox()).toHaveValue('');
    expect(combobox()).toHaveFocus();
  });

  it('still adds typed list text on Enter, and a typed value on blur', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness op="in" onChange={onChange} />);
    await user.type(combobox(), 'one{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(['one']);
    await user.type(combobox(), 'two');
    await user.tab();
    expect(onChange).toHaveBeenLastCalledWith(['one', 'two']);
  });

  it('clicking a suggestion still picks it', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.click(combobox());
    await user.click(await screen.findByRole('option', { name: 'gamma' }));
    expect(onChange).toHaveBeenLastCalledWith('gamma');
  });
});

describe('ValueInput errors', () => {
  it('shows a scalar error only once something is typed, tied to the input', async () => {
    const user = userEvent.setup();
    render(<Harness onChange={() => {}} error="Port must be a number" />);
    expect(screen.queryByText('Port must be a number')).toBeNull();
    await user.type(combobox(), 'x');
    const message = screen.getByText('Port must be a number');
    expect(combobox()).toHaveAttribute('aria-invalid', 'true');
    expect(combobox().getAttribute('aria-describedby')).toBe(message.id);
  });
});
