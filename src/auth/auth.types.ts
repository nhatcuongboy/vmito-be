export interface GoogleProfile {
  googleId: string;
  email: string;
  name: string;
  image?: string;
}

export interface IZaloProfile {
  zaloId: string;
  name: string;
  image?: string;
  email?: string;
  phone?: string;
}

export interface IFacebookProfile {
  facebookId: string;
  name: string;
  image?: string;
  email?: string;
}

export interface UserWithoutPassword {
  id: string;
  email: string;
  name: string;
  role: string;
  image: string | null;
  emailVerified: Date | null;
  gender: string | null;
  level: number | null;
  levelDescription: string | null;
  phone: string | null;
  createdAt: Date;
  updatedAt: Date;
}
