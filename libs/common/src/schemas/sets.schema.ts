import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';

@Schema({ timestamps: true, versionKey: false })
export class Set extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Session' })
  session: Types.ObjectId;

  @Prop(String)
  name: string;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }] })
  players: string[];
}
export const SetSchema = SchemaFactory.createForClass(Set);
// One "Team 1", "Team 2"… per session: if two triggers make teams at the same
// moment (kick-off job, a check-in, a payment), the second insert fails
// instead of making a second set of teams.
SetSchema.index({ session: 1, name: 1 }, { unique: true });
