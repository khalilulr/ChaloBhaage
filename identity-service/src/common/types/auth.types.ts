export interface RequestSubject {
  id: string;
  type: 'guest' | 'user';
  premium: boolean;
}
