import { useMemo, useRef, useState } from 'react';

const initialMembers = [
  { id: 'member-1', initials: 'RK', name: 'Riya Kapoor', email: 'riya@veridex.dev', role: 'Admin', status: 'Active', lastActive: 'Just now', currentUser: true },
  { id: 'member-2', initials: 'ML', name: 'Marcus Lee', email: 'marcus@veridex.dev', role: 'Maintainer', status: 'Active', lastActive: '12 min ago' },
  { id: 'member-3', initials: 'AO', name: 'Amara Okafor', email: 'amara@veridex.dev', role: 'Member', status: 'Active', lastActive: '1 hr ago' },
  { id: 'member-4', initials: 'DR', name: 'Devon Reyes', email: 'devon@veridex.dev', role: 'Viewer', status: 'Active', lastActive: 'Yesterday' },
  { id: 'member-5', initials: 'SP', name: 'Sana Patel', email: 'sana@veridex.dev', role: 'Member', status: 'Active', lastActive: '2 days ago' },
];

const startingInvitations = [
  { id: 'invite-1', email: 'nina@veridex.dev', role: 'Member', sent: 'Dec 25, 2026', expires: 'Jan 1, 2027' },
  { id: 'invite-2', email: 'peter@veridex.dev', role: 'Maintainer', sent: 'Dec 24, 2026', expires: 'Dec 31, 2026' },
  { id: 'invite-3', email: 'alex@veridex.dev', role: 'Viewer', sent: 'Dec 23, 2026', expires: 'Dec 30, 2026' },
];

const roles = [
  { key: 'admin', label: 'Admin' },
  { key: 'maintainer', label: 'Maintainer' },
  { key: 'member', label: 'Member' },
  { key: 'viewer', label: 'Viewer' },
];

const startingPermissions = [
  { id: 'manage-members', name: 'Manage members and invites', description: 'Add people and change workspace roles.', admin: true, maintainer: false, member: false, viewer: false },
  { id: 'manage-settings', name: 'Manage workspace settings', description: 'Update workspace profile and retrieval defaults.', admin: true, maintainer: false, member: false, viewer: false },
  { id: 'run-evaluations', name: 'Run evaluations', description: 'Create and compare evaluation runs.', admin: true, maintainer: true, member: true, viewer: false },
  { id: 'view-audit', name: 'View audit activity', description: 'Review workspace administration and security events.', admin: true, maintainer: true, member: false, viewer: false },
  { id: 'query-knowledge', name: 'Query knowledge base', description: 'Search sources and inspect supporting evidence.', admin: true, maintainer: true, member: true, viewer: true },
];

const startingAudit = [
  { id: 'audit-1', event: 'Retrieval settings updated', actor: 'Riya Kapoor', detail: 'Hybrid retrieval · Tier 2', time: 'Today · 10:42 AM', tone: 'violet' },
  { id: 'audit-2', event: 'Member role changed', actor: 'Riya Kapoor', detail: 'Marcus Lee · Member → Maintainer', time: 'Today · 9:18 AM', tone: 'blue' },
  { id: 'audit-3', event: 'Invitation sent', actor: 'Riya Kapoor', detail: 'nina@veridex.dev · Member', time: 'Dec 25 · 8:54 AM', tone: 'green' },
  { id: 'audit-4', event: 'Knowledge source connected', actor: 'Amara Okafor', detail: 'Engineering handbook · Confluence', time: 'Dec 24 · 4:30 PM', tone: 'cyan' },
];

const usage = [
  { label: 'Member seats', current: 24, maximum: 25, unit: 'seats', tone: 'violet' },
  { label: 'Monthly queries', current: 8492, maximum: 10000, unit: 'queries', tone: 'blue', displayCurrent: '8,492', displayMaximum: '10,000' },
  { label: 'Indexed storage', current: 68.4, maximum: 100, unit: 'GB', tone: 'cyan', displayCurrent: '68.4', displayMaximum: '100' },
  { label: 'Indexed documents', current: 1284, maximum: 5000, unit: 'docs', tone: 'green', displayCurrent: '1,284', displayMaximum: '5,000' },
];

function WorkspaceAdminScreen({ Icon, workspaceName, workspaceDescription, onWorkspaceProfileSave }) {
  const invitationsPanel = useRef(null);
  const [members, setMembers] = useState(initialMembers);
  const activeMemberCount = 24;
  const [invitations, setInvitations] = useState(startingInvitations);
  const [permissions, setPermissions] = useState(startingPermissions);
  const [auditEntries, setAuditEntries] = useState(startingAudit);
  const [memberSearch, setMemberSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('All roles');
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('Member');
  const [profileName, setProfileName] = useState(workspaceName);
  const [profileDescription, setProfileDescription] = useState(workspaceDescription || 'Platform engineering knowledge and investigation workspace.');
  const [notice, setNotice] = useState('');
  const [noticeIsError, setNoticeIsError] = useState(false);

  const visibleMembers = useMemo(() => {
    const query = memberSearch.trim().toLowerCase();
    return members.filter((member) => {
      const matchesQuery = `${member.name} ${member.email}`.toLowerCase().includes(query);
      return matchesQuery && (roleFilter === 'All roles' || member.role === roleFilter);
    });
  }, [members, memberSearch, roleFilter]);

  const addAuditEntry = (event, detail, tone = 'violet') => {
    setAuditEntries((current) => [{
      id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      event,
      actor: 'Riya Kapoor',
      detail,
      time: 'Just now',
      tone,
    }, ...current]);
  };

  const updateMemberRole = (member, role) => {
    if (member.role === role) return;
    setMembers((current) => current.map((item) => item.id === member.id ? { ...item, role } : item));
    addAuditEntry('Member role changed', `${member.name} · ${member.role} → ${role}`, 'blue');
    setNotice(`${member.name}'s role was updated to ${role}.`);
    setNoticeIsError(false);
  };

  const sendInvitation = (event) => {
    event.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    if (invitations.some((invitation) => invitation.email.toLowerCase() === email)) {
      setNotice('An invitation for this email is already pending.');
      setNoticeIsError(true);
      return;
    }

    setInvitations((current) => [{
      id: `invite-${Date.now()}`,
      email,
      role: inviteRole,
      sent: 'Today',
      expires: 'In 7 days',
    }, ...current]);
    addAuditEntry('Invitation sent', `${email} · ${inviteRole}`, 'green');
    setInviteEmail('');
    setShowInviteForm(false);
    setNotice(`Invitation sent to ${email}.`);
    setNoticeIsError(false);
  };

  const revokeInvitation = (invitation) => {
    setInvitations((current) => current.filter((item) => item.id !== invitation.id));
    addAuditEntry('Invitation revoked', `${invitation.email} · ${invitation.role}`, 'amber');
    setNotice(`Invitation for ${invitation.email} was revoked.`);
    setNoticeIsError(false);
  };

  const saveProfile = (event) => {
    event.preventDefault();
    const name = profileName.trim();
    if (!name) {
      setNotice('Workspace name cannot be empty.');
      setNoticeIsError(true);
      return;
    }
    onWorkspaceProfileSave({ workspaceName: name, workspaceDescription: profileDescription.trim() });
    addAuditEntry('Workspace profile updated', name, 'violet');
    setNotice('Workspace profile saved for this session.');
    setNoticeIsError(false);
  };

  const togglePermission = (permission, role) => {
    setPermissions((current) => current.map((item) => (
      item.id === permission.id ? { ...item, [role]: !item[role] } : item
    )));
    addAuditEntry('Permission policy updated', `${permission.name} · ${roles.find((item) => item.key === role)?.label}`, 'violet');
  };

  const inviteMember = () => {
    setShowInviteForm(true);
    setNotice('');
    requestAnimationFrame(() => invitationsPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };

  return (
    <>
      <section className="page-heading admin-page-heading">
        <div>
          <div className="eyebrow"><span /> Workspace administration</div>
          <h1>Workspace Admin</h1>
          <p>Manage people, access, workspace details, and usage for {workspaceName}.</p>
        </div>
        <button className="quick-action primary-action admin-invite-button" type="button" onClick={inviteMember}><Icon name="users" size={14} /> Invite member</button>
      </section>

      {notice && <div className={`admin-notice${noticeIsError ? ' error' : ''}`} role={noticeIsError ? 'alert' : 'status'}><span>{notice}</span><button type="button" onClick={() => setNotice('')} aria-label="Dismiss message">×</button></div>}

      <section className="admin-stat-grid" aria-label="Workspace administration overview">
        <AdminStat Icon={Icon} icon="users" label="Active members" value={activeMemberCount} note="across this workspace" tone="violet" />
        <AdminStat Icon={Icon} icon="bell" label="Pending invitations" value={invitations.length} note="awaiting acceptance" tone="blue" />
        <AdminStat Icon={Icon} icon="settings" label="Workspace roles" value={roles.length} note="Admin · Maintainer · Member · Viewer" tone="cyan" />
        <AdminStat Icon={Icon} icon="chart" label="Seat utilization" value={`${Math.round((activeMemberCount / 25) * 100)}%`} note={`${activeMemberCount} of 25 seats used`} tone="green" />
      </section>

      <section className="panel admin-members-panel">
        <div className="panel-heading admin-panel-heading">
          <div><h2>Members & roles</h2><p>Showing {visibleMembers.length} of {activeMemberCount} active workspace members.</p></div>
          <div className="admin-member-controls">
            <label className="admin-member-search"><Icon name="search" size={13} /><input value={memberSearch} onChange={(event) => setMemberSearch(event.target.value)} placeholder="Find a member" aria-label="Find a member" /></label>
            <label className="admin-role-filter"><span className="sr-only">Filter members by role</span><select value={roleFilter} onChange={(event) => setRoleFilter(event.target.value)}><option>All roles</option>{roles.map((role) => <option key={role.key}>{role.label}</option>)}</select></label>
          </div>
        </div>
        <div className="admin-table-scroll">
          <table className="admin-members-table">
            <thead><tr><th>Member</th><th>Workspace role</th><th>Status</th><th>Last active</th></tr></thead>
            <tbody>
              {visibleMembers.map((member) => (
                <tr key={member.id}>
                  <td><div className="admin-member-cell"><span className={`admin-member-avatar avatar-${member.id.slice(-1)}`}>{member.initials}</span><span><strong>{member.name}{member.currentUser && <small className="you-tag">You</small>}</strong><small>{member.email}</small></span></div></td>
                  <td><label><span className="sr-only">Role for {member.name}</span><select className="admin-member-role" value={member.role} disabled={member.currentUser} onChange={(event) => updateMemberRole(member, event.target.value)}>{roles.map((role) => <option key={role.key}>{role.label}</option>)}</select></label></td>
                  <td><span className="admin-member-status"><i className="status-dot green" />{member.status}</span></td>
                  <td className="admin-last-active">{member.lastActive}</td>
                </tr>
              ))}
              {visibleMembers.length === 0 && <tr><td className="admin-empty-row" colSpan="4">No members match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="admin-table-footer"><span>Role changes are recorded in the audit log.</span><span>{visibleMembers.length} shown</span></div>
      </section>

      <section className="admin-two-column-grid">
        <section className="panel admin-panel">
          <div className="panel-heading admin-panel-heading">
            <div><h2>Workspace profile</h2><p>Identity and details visible to workspace members.</p></div>
            <span className="admin-panel-icon violet"><Icon name="settings" size={14} /></span>
          </div>
          <form className="admin-profile-form" onSubmit={saveProfile}>
            <label className="admin-field" htmlFor="admin-workspace-name"><span>Workspace name</span><input id="admin-workspace-name" value={profileName} maxLength={64} onChange={(event) => setProfileName(event.target.value)} /></label>
            <label className="admin-field" htmlFor="admin-workspace-slug"><span>Workspace slug</span><input id="admin-workspace-slug" value="prod-core" readOnly /><small>Used in workspace links and API context.</small></label>
            <label className="admin-field admin-description-field" htmlFor="admin-workspace-description"><span>Description</span><textarea id="admin-workspace-description" rows="3" maxLength={180} value={profileDescription} onChange={(event) => setProfileDescription(event.target.value)} /></label>
            <div className="admin-profile-footer"><span><i className="status-dot green" /> Private · Members only</span><button className="admin-secondary-button" type="submit">Save profile</button></div>
          </form>
        </section>

        <section className="panel admin-panel admin-permissions-panel">
          <div className="panel-heading admin-panel-heading">
            <div><h2>Permission policies</h2><p>Default capabilities by workspace role.</p></div>
            <span className="admin-panel-icon blue"><Icon name="settings" size={14} /></span>
          </div>
          <div className="admin-table-scroll">
            <table className="admin-permissions-table">
              <thead><tr><th>Capability</th>{roles.map((role) => <th key={role.key}>{role.label}</th>)}</tr></thead>
              <tbody>
                {permissions.map((permission) => (
                  <tr key={permission.id}>
                    <td><strong>{permission.name}</strong><small>{permission.description}</small></td>
                    {roles.map((role) => (
                      <td key={role.key}>
                        {role.key === 'admin' ? <span className="admin-always-on" title="Admin permissions are always enabled">Always on</span> : (
                          <button className={`permission-toggle${permission[role.key] ? ' enabled' : ''}`} type="button" role="switch" aria-checked={permission[role.key]} aria-label={`${permission.name} for ${role.label}`} onClick={() => togglePermission(permission, role.key)}><span /></button>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="admin-permissions-note">Admin access is required to manage roles and workspace policies.</p>
        </section>
      </section>

      <section className="admin-two-column-grid">
        <section className="panel admin-panel admin-invitations-panel" ref={invitationsPanel}>
          <div className="panel-heading admin-panel-heading">
            <div><h2>Pending invitations <span className="admin-count-pill">{invitations.length}</span></h2><p>Invitations expire 7 days after they are sent.</p></div>
            <button className="admin-quiet-button" type="button" onClick={() => setShowInviteForm((current) => !current)}>{showInviteForm ? 'Close' : 'Invite'}</button>
          </div>
          {showInviteForm && (
            <form className="admin-invite-form" onSubmit={sendInvitation}>
              <label className="admin-field" htmlFor="invite-member-email"><span>Email address</span><input id="invite-member-email" type="email" required value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} placeholder="name@company.com" /></label>
              <label className="admin-field" htmlFor="invite-member-role"><span>Role</span><select id="invite-member-role" value={inviteRole} onChange={(event) => setInviteRole(event.target.value)}>{roles.filter((role) => role.key !== 'admin').map((role) => <option key={role.key}>{role.label}</option>)}</select></label>
              <button className="admin-secondary-button" type="submit">Send invitation</button>
            </form>
          )}
          <div className="admin-invitation-list">
            {invitations.map((invitation) => (
              <div className="admin-invitation-row" key={invitation.id}>
                <span className="invitation-avatar"><Icon name="users" size={13} /></span>
                <span className="admin-invitation-copy"><strong>{invitation.email}</strong><small>{invitation.role} · Sent {invitation.sent}</small></span>
                <span className="admin-invitation-expiry">Expires {invitation.expires}</span>
                <button className="admin-revoke-button" type="button" onClick={() => revokeInvitation(invitation)} aria-label={`Revoke invitation for ${invitation.email}`}>Revoke</button>
              </div>
            ))}
            {invitations.length === 0 && <p className="admin-empty-invitations">No pending invitations.</p>}
          </div>
        </section>

        <section className="panel admin-panel admin-usage-panel">
          <div className="panel-heading admin-panel-heading">
            <div><h2>Usage & plan</h2><p>Business plan · Resets Jan 1, 2027</p></div>
            <span className="admin-plan-badge">Business</span>
          </div>
          <div className="admin-usage-list">
            {usage.map((item) => {
              const percentage = Math.min(100, (item.current / item.maximum) * 100);
              return (
                <div className="admin-usage-item" key={item.label}>
                  <div className="admin-usage-label"><strong>{item.label}</strong><span>{item.displayCurrent || item.current} <small>/ {item.displayMaximum || item.maximum} {item.unit}</small></span></div>
                  <div className={`admin-usage-track ${item.tone}`}><span style={{ width: `${percentage}%` }} /></div>
                </div>
              );
            })}
          </div>
          <button className="admin-plan-link" type="button" onClick={() => { setNotice('Plan changes are managed by your Veridex account team.'); setNoticeIsError(false); }}>View plan details <Icon name="arrow" size={13} /></button>
        </section>
      </section>

      <section className="panel admin-panel admin-audit-panel">
        <div className="panel-heading admin-panel-heading">
          <div><h2>Audit activity</h2><p>Recent administrative and security events in this workspace.</p></div>
          <span className="admin-audit-label"><Icon name="clock" size={12} /> Latest activity</span>
        </div>
        <div className="admin-table-scroll">
          <table className="admin-audit-table">
            <thead><tr><th>Event</th><th>Actor</th><th>Details</th><th>Time</th></tr></thead>
            <tbody>
              {auditEntries.slice(0, 8).map((entry) => (
                <tr key={entry.id}>
                  <td><span className={`admin-audit-event-icon ${entry.tone}`}><Icon name="clock" size={12} /></span><strong>{entry.event}</strong></td>
                  <td>{entry.actor}</td>
                  <td>{entry.detail}</td>
                  <td className="admin-audit-time">{entry.time}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <footer className="page-footer"><span>Veridex · Workspace administration</span><span><i className="status-dot green" /> Admin access enabled</span></footer>
    </>
  );
}

function AdminStat({ Icon, icon, label, value, note, tone }) {
  return (
    <article className="panel admin-stat-card">
      <div className="admin-stat-heading"><span className={`admin-stat-icon ${tone}`}><Icon name={icon} size={15} /></span><span>{label}</span></div>
      <strong>{value}</strong>
      <small>{note}</small>
    </article>
  );
}

export default WorkspaceAdminScreen;
