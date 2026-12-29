import { server } from '@/test/mocks/node';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import type { CommentResponseDto } from '@/services/apis/gen/queries';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { ActivityTimeline } from './activity-timeline';

vi.mock('@/utils/authClient', () => ({
  useSession: () => ({ data: { user: { id: 'me', name: 'Me' } } }),
}));

const comment = (
  id: string,
  extra: Partial<CommentResponseDto> = {},
): CommentResponseDto => ({
  id,
  content: `comment ${id}`,
  type: 'content',
  issueId: 'iss-1',
  isCanEdit: true,
  isCanDelete: true,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  author: { id: 'me', name: 'Me Myself', image: null },
  repComment: null,
  ...extra,
});

const page = (data: CommentResponseDto[]) => ({
  data,
  total: data.length,
  page: 1,
  limit: 100,
  hasNextPage: false,
  pageCount: 1,
});

describe('ActivityTimeline', () => {
  it('shows only the comment box when nothing happened yet', async () => {
    server.use(
      http.get('/api/issues/:id/comments', () => HttpResponse.json(page([]))),
    );
    renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );
    await screen.findByRole('textbox', { name: 'Comment' });
    await waitFor(() =>
      expect(screen.queryByTestId('timeline-loading')).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.getByTestId('activity-timeline').children).toHaveLength(1);
  });

  it('renders comments oldest first with reply snippet and system activity lines', async () => {
    server.use(
      http.get('/api/issues/:id/comments', () =>
        HttpResponse.json(
          page([
            comment('c1', {
              type: 'system',
              content: 'Status changed from open to in_progress',
              isCanEdit: false,
              isCanDelete: false,
            }),
            comment('c2', { content: 'first words' }),
            comment('c3', {
              content: 'a reply',
              author: { id: 'other', name: 'Other Person' },
              repComment: {
                id: 'c2',
                snippet: 'first words',
                deleted: false,
                author: { id: 'me', name: 'Me Myself' },
              },
            }),
          ]),
        ),
      ),
    );
    renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );

    const activity = await screen.findByTestId('timeline-event');
    expect(activity).toHaveTextContent(
      'Status changed from open to in_progress',
    );
    // System activity lines carry no edit/delete controls.
    expect(activity.querySelector('button')).toBeNull();

    const items = screen.getAllByTestId('comment-item');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('first words');
    expect(items[1]).toHaveTextContent('Other Person');
    expect(items[1]).toHaveTextContent('Me Myself: first words');
  });

  it('offers edit/delete only on own comments', async () => {
    server.use(
      http.get('/api/issues/:id/comments', () =>
        HttpResponse.json(
          page([
            comment('mine'),
            comment('theirs', {
              author: { id: 'other', name: 'Other Person' },
            }),
          ]),
        ),
      ),
    );
    const { user } = renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );
    await screen.findByText('comment mine');
    const [mine, theirs] = screen.getAllByRole('button', { name: 'Actions' });
    const items = () =>
      screen.getAllByRole('menuitem').map((item) => item.textContent);

    await user.click(mine);
    expect(items()).toEqual(['Reply', 'Edit comment', 'Delete comment']);
    await user.keyboard('{Escape}');
    await user.click(theirs);
    expect(items()).toEqual(['Reply']);
  });

  it('posts a comment and refetches', async () => {
    let posted: unknown;
    let list: CommentResponseDto[] = [];
    server.use(
      http.get('/api/vulnerabilities/:id/comments', () =>
        HttpResponse.json(page(list)),
      ),
      http.post('/api/vulnerabilities/:id/comments', async ({ request }) => {
        posted = await request.json();
        list = [comment('new', { content: 'hello there' })];
        return HttpResponse.json(list[0]);
      }),
    );
    const { user } = renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'vulnerability', id: 'v-1' }}
        label="Activity"
      />,
    );
    await user.type(
      await screen.findByRole('textbox', { name: 'Comment' }),
      'hello there',
    );
    await user.click(screen.getByRole('button', { name: 'Comment' }));

    await waitFor(() => expect(posted).toEqual({ content: 'hello there' }));
    expect(await screen.findByText('hello there')).toBeInTheDocument();
  });

  it('edits an own comment', async () => {
    let patched: unknown;
    server.use(
      http.get('/api/issues/:id/comments', () =>
        HttpResponse.json(page([comment('mine')])),
      ),
      http.patch('/api/comments/:id', async ({ request, params }) => {
        patched = { id: params.id, body: await request.json() };
        return HttpResponse.json(comment('mine'));
      }),
    );
    const { user } = renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );
    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit comment' }));
    const box = screen.getByRole('textbox', { name: 'Edit comment text' });
    await waitFor(() => expect(box).toHaveFocus());
    await user.clear(box);
    await user.type(box, 'changed');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(patched).toEqual({ id: 'mine', body: { content: 'changed' } }),
    );
  });

  it('replies from the menu, with the comment box ready to type in', async () => {
    let posted: unknown;
    server.use(
      http.get('/api/issues/:id/comments', () =>
        HttpResponse.json(page([comment('mine')])),
      ),
      http.post('/api/issues/:id/comments', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json(comment('new'));
      }),
    );
    const { user } = renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );
    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Reply' }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveFocus(),
    );
    await user.keyboard('sure');
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() =>
      expect(posted).toEqual({ content: 'sure', repCommentId: 'mine' }),
    );
  });

  it('deletes from the menu after a confirmation', async () => {
    let deleted: unknown;
    server.use(
      http.get('/api/issues/:id/comments', () =>
        HttpResponse.json(page([comment('mine')])),
      ),
      http.delete('/api/comments/:id', ({ params }) => {
        deleted = params.id;
        return HttpResponse.json({});
      }),
    );
    const { user } = renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );
    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete comment' }));
    expect(deleted).toBeUndefined();
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleted).toBe('mine'));
  });

  it('stops replying to a comment once it is deleted', async () => {
    let list = [comment('mine')];
    server.use(
      http.get('/api/issues/:id/comments', () => HttpResponse.json(page(list))),
      http.delete('/api/comments/:id', () => {
        list = [];
        return HttpResponse.json({});
      }),
    );
    const { user } = renderWithProviders(
      <ActivityTimeline
        subject={{ type: 'issue', id: 'iss-1' }}
        label="Activity"
      />,
    );
    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Reply' }));
    const cancelReply = { name: 'Cancel reply' };
    expect(await screen.findByRole('button', cancelReply)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete comment' }));
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', cancelReply)).not.toBeInTheDocument(),
    );
  });
});
