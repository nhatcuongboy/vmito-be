export type PostCount = {
  likes?: number;
  comments?: number;
  shares?: number;
};

export type NormalizablePost = {
  images?: unknown;
  _count?: PostCount | null;
  likes?: unknown;
  engagementBoost?: { currentCount?: number } | null;
  originalPost?: NormalizablePost | null;
};

export type NormalizedPost<T extends NormalizablePost> = Omit<
  T,
  'images' | '_count' | 'originalPost' | 'likes' | 'engagementBoost'
> & {
  images: unknown[];
  _count: {
    likes: number;
    comments: number;
    shares: number;
  };
  originalPost: NormalizedPost<NormalizablePost> | null | undefined;
  isLiked: boolean;
  likes: undefined;
  engagementBoost: undefined;
};

/** Shapes a post for the API: counts (incl. engagement boost), isLiked, nested shares. */
export function normalizePost<T extends NormalizablePost>(
  post: T,
  userId?: string
): NormalizedPost<T> {
  const likes = Array.isArray(post.likes) ? post.likes : [];
  const count = post._count ?? {};
  const engagementBoostCount = post.engagementBoost?.currentCount ?? 0;
  const originalPost: NormalizedPost<NormalizablePost> | null | undefined =
    post.originalPost ? normalizePost(post.originalPost) : post.originalPost;

  return {
    ...post,
    images: Array.isArray(post.images) ? post.images : [],
    _count: {
      likes: (count.likes ?? 0) + engagementBoostCount,
      comments: count.comments ?? 0,
      shares: count.shares ?? 0,
    },
    originalPost,
    isLiked: userId ? likes.length > 0 : false,
    likes: undefined,
    engagementBoost: undefined,
  };
}
