import { Workspace } from './models/Workspace.js';
import { WorkspaceMember } from './models/WorkspaceMember.js';

function workspaceSlug(name, email) {
  return String(name || email || 'workspace').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'workspace';
}

export async function ensureWorkspace(user) {
  if (user.workspaceId) {
    const existing = await Workspace.findById(user.workspaceId);
    if (existing) return existing;
  }
  const baseSlug = workspaceSlug(user.name, user.email);
  const existingByOwner = await Workspace.findOne({ ownerId: user._id });
  if (existingByOwner) {
    user.workspaceId = existingByOwner._id;
    await user.save();
    return existingByOwner;
  }
  let slug = baseSlug;
  let suffix = 2;
  while (await Workspace.exists({ slug })) slug = `${baseSlug}-${suffix++}`;
  const workspace = await Workspace.create({ name: `${user.name}'s workspace`, slug, ownerId: user._id, members: [{ userId: user._id, role: 'admin' }] });
  try {
    user.workspaceId = workspace._id;
    await user.save();
    await WorkspaceMember.updateOne(
      { workspaceId: workspace._id, userId: user._id },
      { $setOnInsert: { role: 'admin', status: 'active', joinedAt: new Date() } },
      { upsert: true },
    );
    return workspace;
  } catch (error) {
    await Workspace.deleteOne({ _id: workspace._id }).catch(() => {});
    throw error;
  }
}

export async function workspaceMembers(user) {
  const workspace = await ensureWorkspace(user);
  let members = await WorkspaceMember.find({ workspaceId: workspace._id, status: 'active' })
    .populate('userId', 'name email role workspaceId')
    .sort({ joinedAt: 1 })
    .lean();

  // Backfill the normalized collection from the legacy embedded array once.
  const normalizedIds = new Set(members.map((member) => String(member.userId?._id || member.userId)));
  const missingLegacyMembers = (workspace.members || []).filter((member) => !normalizedIds.has(String(member.userId)));
  if (missingLegacyMembers.length) {
    await WorkspaceMember.bulkWrite(missingLegacyMembers.map((member) => ({
      updateOne: {
        filter: { workspaceId: workspace._id, userId: member.userId },
        update: { $setOnInsert: { role: member.role, status: 'active', joinedAt: member.joinedAt || new Date() } },
        upsert: true,
      },
    })), { ordered: false });
    members = await WorkspaceMember.find({ workspaceId: workspace._id, status: 'active' })
      .populate('userId', 'name email role workspaceId')
      .sort({ joinedAt: 1 })
      .lean();
  }
  return { workspace, members };
}

export async function workspaceRole(user) {
  const workspace = await ensureWorkspace(user);
  const member = await WorkspaceMember.findOne({ workspaceId: workspace._id, userId: user._id, status: 'active' }).lean();
  if (member) return member.role;
  const legacyMember = workspace.members?.find((entry) => String(entry.userId) === String(user._id));
  return legacyMember?.role || user.role;
}
