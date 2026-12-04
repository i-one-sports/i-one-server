import { Injectable, Logger } from '@nestjs/common';
import { AbstractRepository, User } from '@app/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types, UpdateQuery } from 'mongoose';

@Injectable()
export class UserRepository extends AbstractRepository<User> {
  protected readonly logger = new Logger(UserRepository.name);

  constructor(@InjectModel(User.name) UserModel: Model<User>) {
    super(UserModel);
  }

  // Wipes a user's personal data (account deletion). Only applies to a user
  // who isn't deleted yet. (currentSession isn't checked: it can be stale —
  // the caller checks real session membership instead.)
  async anonymise(userId: Types.ObjectId, update: UpdateQuery<User>, session: ClientSession): Promise<boolean> {
    const updated = await this.model.findOneAndUpdate(
      { _id: userId, deletedAt: null },
      update,
      { new: true, session },
    );
    return updated !== null;
  }

  // Only the fields safe to show other players.
  async publicProfiles(ids: any[]) {
    return this.findRaw().find({ _id: { $in: ids } }).select('firstName lastName nickname avatar position').lean();
  }

  // Email and first name for notifying these users; deleted accounts are left out.
  async contactsOf(ids: Types.ObjectId[]): Promise<Map<string, { email?: string; firstName?: string }>> {
    if (!ids.length) return new Map();
    const users = await this.model
      .find({ _id: { $in: ids }, deletedAt: null })
      .select('email firstName')
      .lean<Array<{ _id: Types.ObjectId; email?: string; firstName?: string }>>()
      .exec();
    return new Map(users.map((u) => [u._id.toString(), { email: u.email, firstName: u.firstName }]));
  }

  async positionsOf(ids: any[]): Promise<Map<string, string>> {
    const users = await this.findRaw().find({ _id: { $in: ids } }).select('position').lean();
    return new Map(users.map((u: any) => [u._id.toString(), u.position]));
  }
}
