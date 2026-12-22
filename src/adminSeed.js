import bcrypt from 'bcryptjs';
import { User } from './models/User.js';
import { WorkspaceMember } from './models/WorkspaceMember.js';
import { ensureWorkspace } from './workspace.js';

export async function seedAdminFromEnvironment() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '');
  const name = String(process.env.ADMIN_NAME || 'Workspace Admin').trim();
  const resetPassword = process.env.ADMIN_RESET_PASSWORD === 'true';

  if (!email && !password) return { configured: false, created: false };
  if (!email || !email.includes('@')) throw new Error('ADMIN_EMAIL must be a valid email address.');
  if (password.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters.');
  if (!name) throw new Error('ADMIN_NAME cannot be empty.');

  let user = await User.findOne({ email }).select('+passwordHash');
  const created = !user;
  if (!user) {
    user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12), role: 'admin' });
  } else {
    user.name = name;
    user.role = 'admin';
    if (resetPassword) user.passwordHash = await bcrypt.hash(password, 12);
    else if (!(await bcrypt.compare(password, user.passwordHash))) {
      throw new Error('The existing admin password differs from ADMIN_PASSWORD. Set ADMIN_RESET_PASSWORD=true to replace it.');
    }
    await user.save();
  }

  const workspace = await ensureWorkspace(user);
  await WorkspaceMember.updateOne(
    { workspaceId: workspace._id, userId: user._id },
    { $set: { role: 'admin', status: 'active' }, $setOnInsert: { joinedAt: new Date() } },
    { upsert: true },
  );
  const embeddedMember = workspace.members?.find((member) => String(member.userId) === String(user._id));
  if (embeddedMember && embeddedMember.role !== 'admin') {
    embeddedMember.role = 'admin';
    await workspace.save();
  }
  return { configured: true, created, email: user.email, workspace: workspace.slug, passwordReset: resetPassword };
}
