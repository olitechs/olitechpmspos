// Platform authentication service — Supabase-backed.
//
// This replaces the previous localStorage-only implementation. The public
// interface (getCurrentUser/register/login/logout/requestPasswordReset/
// resetPassword) is kept identical on purpose so AuthContext.jsx and every
// page that calls it (Login, Register, ForgotPassword, ResetPassword)
// needed no changes.
//
// Real security now lives server-side: Supabase Auth verifies passwords
// and issues sessions; Postgres RLS (see supabase/migrations) decides what
// each authenticated user can read/write. This file is just a thin,
// UI-friendly wrapper around that.

import { supabase } from '@/lib/supabaseClient';
import { canAccessApp, normalizeAppRole, getPackageModules } from '@/data/modules/navArchitecture';
import { isSubscriptionBlockedForUser } from '@/lib/subscriptionAccess';

export const STAFF_ROLES = [
  'super_admin','hotel_admin','front_office_manager','receptionist','front_desk',
  'pos_staff','waiter','cashier','store_manager','storekeeper','fb_manager','housekeeping_supervisor',
];
export const MODULE_NAMES = ['backoffice','frontoffice','pos','store'];
export const ROLE_LABELS = {
  super_admin: 'Super Admin / Owner', hotel_admin: 'Hotel Admin', front_office_manager: 'Front Office Manager',
  receptionist: 'Receptionist', front_desk: 'Front Desk', pos_staff: 'POS Staff', waiter: 'Waiter', cashier: 'Cashier',
  store_manager: 'Store Manager', storekeeper: 'Storekeeper', fb_manager: 'F&B Manager', housekeeping_supervisor: 'Housekeeping Supervisor',
};
export function normalizeStaffRole(role) {
  const value = String(role || '').toLowerCase().trim().replace(/\s+/g, '_');
	const aliases = { owner:'hotel_admin', administrator:'hotel_admin', general_manager:'hotel_admin', manager:'front_office_manager', storekeeper:'storekeeper', store_keeper:'storekeeper', housekeeping:'housekeeping_supervisor' };
  return aliases[value] || value;
}
export function getDefaultModulesForRole(role) {
  switch (normalizeStaffRole(role)) {
    case 'super_admin': case 'hotel_admin': return [...MODULE_NAMES];
    case 'front_office_manager': return ['frontoffice'];
    case 'receptionist': case 'front_desk': return ['frontoffice','pos'];
    case 'pos_staff': case 'waiter': case 'cashier': return ['pos'];
    case 'store_manager': case 'storekeeper': return ['store'];
    case 'fb_manager': return ['pos','store'];
    case 'housekeeping_supervisor': return ['frontoffice'];
    default: return [];
  }
}

export function hasSubscriptionModule(user, module) {
  if (user?.isPlatformOwner) return true;
  const modules = user?.subscription?.enabled_modules || [];
  const normalized = module === 'stores' ? 'store' : module;
  return modules.includes(normalized);
}
export function canRoleUseModule(user, module) {
  if (user?.isPlatformOwner) return true;
  const role = normalizeStaffRole(getSessionStaff()?.role || user?.staff?.role || user?.propertyRole || user?.role);
  if (role === 'super_admin' || role === 'hotel_admin') return true;
  const assigned = getSessionStaff()?.assigned_modules || user?.staff?.assigned_modules || [];
  if (assigned.length) return assigned.includes(module === 'stores' ? 'store' : module);
  return getDefaultModulesForRole(role).includes(module === 'stores' ? 'store' : module);
}
export function canUseModule(user, module) { return hasSubscriptionModule(user, module) && canRoleUseModule(user, module); }

// ---------------------------------------------------------------------------
// Workspace-level access with employee permissions.
//
// `isEmployeeScopedUser` is deliberately narrow: only an account that
// (a) is not a platform owner, (b) is not a property owner/administrator and
// (c) has a server-resolved permission summary is treated as a scoped
// employee. Everyone else keeps the pre-existing role/package behavior, so a
// missing employee-management migration can never lock an existing property
// out of its own workspaces.
// ---------------------------------------------------------------------------
export function isEmployeeScopedUser(user) {
  return !!user && !user.isPlatformOwner
    && !['owner', 'admin'].includes(String(user?.propertyRole || '').toLowerCase())
    && !!user.staff;
}

const APP_WORKSPACE = { pos: 'pos', frontoffice: 'frontoffice', stores: 'store', backoffice: 'backoffice' };

// Phase 4: a blocked entitlement (expired, suspended, cancelled, pending…)
// removes every operational workspace. Platform owners always keep full
// access. Once a property is resolved, entitlement lookup failures are
// represented as an explicit unavailable state; the shared resolver only
// treats that state as blocking when explicit billing dates have elapsed, so a
// schema-cache blip cannot lock every legacy property out at once.
export function isSubscriptionBlocked(user) {
  if (!user || user.isPlatformOwner) return false;
  return isSubscriptionBlockedForUser(user);
}

// The only paths an owner of a blocked property may still reach: renewal,
// billing and support. Everything else renders the suspension screen.
export function isRenewalPath(pathname) {
  const path = String(pathname || '/').split('?')[0].replace(/\/+$/, '');
  return /^\/backoffice\/(?:settings\/)?billing$/.test(path)
    || /^\/backoffice\/help(?:\/|$)/.test(path);
}

function assignedWorkspaceModules(user) {
  const staff = user?.staff;
  if (!staff || staff.is_active === false) return [];
  const assigned = Array.isArray(staff.assigned_modules)
    ? staff.assigned_modules.map((module) => module === 'stores' ? 'store' : module)
    : [];
  // An explicit assignment takes precedence. For legacy staff records without
  // assigned_modules, retain the role-to-workspace mapping.
  return assigned.length ? assigned : getDefaultModulesForRole(staff.role || user?.propertyRole);
}

const WORKSPACE_ACCESS_CODES = {
  pos: 'pos.access',
  frontoffice: 'front_office.access',
  stores: 'stores.access',
  backoffice: 'back_office.access',
};

export function canUseApp(user, app) {
  if (!user || !app) return false;
  if (user.isPlatformOwner) return true;
  if (isSubscriptionBlocked(user)) return false;
  const pkg = String(user?.property?.package || 'none').toLowerCase();
  if (pkg === 'none' || !getPackageModules(pkg).includes(app)) return false;
  if (['owner', 'admin'].includes(String(user?.propertyRole || '').toLowerCase())) return true;
  if (!user.staff || user.staff.is_active === false) return false;
  const workspace = APP_WORKSPACE[app];
  const accessCode = WORKSPACE_ACCESS_CODES[app];
  if (!workspace || !accessCode) return false;
  const codes = Array.isArray(user.permissions?.codes) ? user.permissions.codes : [];
  const workspaces = Array.isArray(user.permissions?.workspaces) ? user.permissions.workspaces : [];
  // The staff record's explicit workspace assignment is the minimum grant
  // needed to enter that workspace. Granular page/action permissions remain
  // governed by the server permission summary and are not inferred here.
  if (assignedWorkspaceModules(user).includes(workspace)) return true;
  return codes.includes(accessCode) && workspaces.includes(workspace);
}

// Individual page access is separate from workspace access. Unknown routes
// default to the workspace access gate; sensitive areas require their own code.
const PATH_PERMISSION_RULES = [
  [/^\/backoffice\/?$/, 'back_office.access'],
  [/^\/backoffice\/help(?:\/|$)/, 'back_office.access'],
  [/^\/backoffice\/customers(?:\/|$)/, 'back_office.access'],
  [/^\/backoffice\/integrations(?:\/|$)/, 'back_office.settings.manage'],
  [/^\/frontoffice\/?$/, 'front_office.access'],
  [/^\/frontoffice\/dashboard(?:\/|$)/, 'front_office.access'],
  [/^\/frontoffice\/(?:room-planner|rooms|housekeeping|channels|manuals|assistance)(?:\/|$)/, 'front_office.access'],
  [/^\/frontoffice\/(?:structure|configuration|tags)(?:\/|$)/, 'back_office.settings.manage'],
  [/^\/frontoffice\/statistics(?:\/|$)/, 'back_office.reports.view'],
  [/^\/frontoffice\/services\/(?:room-charges|minibar)(?:\/|$)/, 'front_office.folio.post_charge'],
  [/^\/frontoffice\/services(?:\/|$)/, 'front_office.access'],
  [/^\/stores\/?$/, 'stores.access'],
  [/^\/stores\/(?:kds|stock-alerts)(?:\/|$)/, 'stores.inventory.view'],
  [/^\/stores\/reports\/transfers(?:\/|$)/, 'stores.stock.transfer'],
  [/^\/stores\/reports\/requisitions(?:\/|$)/, 'stores.requisition.view'],
  [/^\/stores\/requisitions(?:\/|$)/, 'stores.requisition.view'],
  [/^\/stores\/request-stock(?:\/|$)/, 'stores.requisition.create'],
  [/^\/stores\/issue-notes(?:\/|$)/, 'stores.requisition.receive'],
  [/^\/stores\/reports(?:\/|$)/, 'stores.inventory.view'],
  [/^\/stores\/manage(?:\/|$)/, 'back_office.settings.manage'],
  [/^\/backoffice\/reports(?:\/|$)/, 'back_office.reports.view'],
  [/^\/backoffice\/employees(?:\/|$)/, 'back_office.employees.manage'],
  [/^\/backoffice\/settings(?:\/|$)/, 'back_office.settings.manage'],
  [/^\/backoffice\/items(?:\/|$)/, 'back_office.items.manage'],
  [/^\/backoffice\/inventory\/transfer-orders(?:\/|$)/, 'stores.stock.transfer'],
  [/^\/backoffice\/inventory\/cost-centres(?:\/|$)/, 'stores.costcentre.manage'],
  [/^\/backoffice\/inventory(?:\/|$)/, 'back_office.items.manage'],
  [/^\/backoffice\/stores(?:\/|$)/, 'back_office.items.manage'],
  [/^\/backoffice\/pos-devices(?:\/|$)/, 'back_office.settings.manage'],
  [/^\/backoffice\/printers(?:\/|$)/, 'back_office.settings.manage'],
  [/^\/stores\/stock(?:\/|$)/, 'stores.inventory.view'],
  [/^\/stores\/purchasing(?:\/|$)/, 'stores.suppliers.manage'],
  [/^\/stores\/transfers(?:\/|$)/, 'stores.stock.transfer'],
  [/^\/stores\/inventory\/(?:counts|stock-adjustments)(?:\/|$)/, 'stores.stock.adjust'],
  [/^\/stores\/inventory\/productions(?:\/|$)/, 'stores.production.post'],
  [/^\/stores\/inventory(?:\/|$)/, 'stores.inventory.view'],
  [/^\/stores\/labels(?:\/|$)/, 'stores.inventory.view'],
  [/^\/pos(?:\/|$)/, 'pos.access'],
  [/^\/backoffice\/billing(?:\/|$)/, 'back_office.billing.manage'],
  [/^\/frontoffice\/reservations(?:\/|$)/, 'front_office.reservations.view'],
  [/^\/frontoffice\/check-in(?:\/|$)/, 'front_office.checkin'],
  [/^\/frontoffice\/folio(?:\/|$)/, 'front_office.folio.view'],
  [/^\/frontoffice\/night-audit(?:\/|$)/, 'back_office.reports.view'],
];
export function canAccessPath(user, pathname) {
  if (!user) return false;
  if (user.isPlatformOwner || ['owner', 'admin'].includes(String(user?.propertyRole || '').toLowerCase())) return true;
  const path = String(pathname || '/').split('?')[0].replace(/\/$/, '') || '/';
  const rule = PATH_PERMISSION_RULES.find(([pattern]) => pattern.test(path));
  return rule ? hasPermissionCode(user, rule[1]) : false;
}

// Employee UI checks fail closed. The database RPC/RLS layer remains the
// authoritative enforcement point for reads and writes.
export function hasPermissionCode(user, code) {
  if (!user) return false;
  if (user.isPlatformOwner || ['owner', 'admin'].includes(String(user?.propertyRole || '').toLowerCase())) return true;
  if (!user.staff || user.staff.is_active === false) return false;
  const codes = Array.isArray(user.permissions?.codes) ? user.permissions.codes : [];
  if (codes.includes(code)) return true;
  const assigned = assignedWorkspaceModules(user);
  const baseWorkspace = Object.entries(WORKSPACE_ACCESS_CODES).find(([, accessCode]) => accessCode === code)?.[0];
  const normalizedWorkspace = baseWorkspace === 'stores' ? 'store' : baseWorkspace;
  // Workspace assignment grants only the workspace landing page. It does not
  // grant inventory, reports, settings, or other granular capabilities.
  return !!normalizedWorkspace && assigned.includes(normalizedWorkspace);
}

export function generatePin(length = 4) {
  const digits = [];
  const bytes = new Uint32Array(length);
  globalThis.crypto?.getRandomValues?.(bytes);
  for (let i = 0; i < length; i += 1) digits.push(String((bytes[i] || Math.floor(Math.random() * 10)) % 10));
  if (digits[0] === '0') digits[0] = '1';
  return digits.join('');
}
export function getSessionStaff() {
  try { return JSON.parse(sessionStorage.getItem('olitech_active_staff_v2') || 'null'); } catch { return null; }
}
export async function hashPin(pin) {
  const value = String(pin || '');
  if (!/^\d{4,6}$/.test(value)) throw new Error('PIN must contain 4 to 6 digits.');
  if (!globalThis.crypto?.subtle) throw new Error('Secure PIN hashing is not available in this browser.');
  const bytes = new TextEncoder().encode(`OliTechs::PIN::${value}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2,'0')).join('');
}

function toAppUser({ profile, property, propertyRole, staff = null, subscription = null, permissions = null, entitlement = null }) {
	if (!profile) return null;
	return {
		id: profile.id,
		name: profile.full_name || profile.email,
		email: profile.email,
		// Kept for backward compatibility with existing UI that reads
		// `user.role` as a simple display label.
		role: profile.platform_role === 'platform_owner' ? 'Platform Owner' : propertyRole === 'owner' ? 'Administrator' : 'Staff',
		platformRole: profile.platform_role,
		isPlatformOwner: profile.platform_role === 'platform_owner',
		property: property || null,
		propertyRole: propertyRole || null,
		staff,
		subscription,
		permissions,
		// Phase 4: server-computed subscription entitlement (fn_property_
		// entitlement). The database evaluator is authoritative; the client
		// only renders its decision and never computes access itself.
		entitlement,
		package: property?.package || 'none',
	};
}

// Property applications are created server-side by the auth trigger.
// The authenticated safety-net below also repairs older accounts and makes
// the registration flow idempotent without weakening RLS.

async function loadCurrentUserDetails() {
	const { data: authData } = await supabase.auth.getUser();
	const authUser = authData?.user;
	if (!authUser) return null;

	const { data: profile, error: profileError } = await supabase
		.from('profiles')
		.select('*')
		.eq('id', authUser.id)
		.single();
	if (profileError || !profile) return null;

	// Platform owners aren't necessarily tied to a property.
	if (profile.platform_role === 'platform_owner') {
		return toAppUser({ profile, property: null, propertyRole: null });
	}

	// Only genuine owner signups may create a pending property. Invited employees
	// must never run this safety-net: they join the administrator's existing
	// property through fn_accept_employee_invitation instead.
	if (authUser.user_metadata?.pending_owner_signup === true) {
		const { error: ensureError } = await supabase.rpc('ensure_my_pending_property', {
			p_business_name: authUser.user_metadata?.pending_business_name || null,
		});
		if (ensureError) {
			console.error('[authService] ensure_my_pending_property failed:', ensureError.message);
		}
	}
	// A regular user's primary property — a person can technically belong
	// to more than one property later, but the login/onboarding flow only
	// needs "their" property today.
	const { data: memberships, error: membershipError } = await supabase
		.from('property_users')
		.select('role, property_id, property:properties(*)')
		.eq('user_id', authUser.id)
		.limit(10);

	// A user can be assigned to more than one property. The previous
	// maybeSingle() call returned no membership when that happened, which made
	// the entire hotel/backoffice side appear unavailable. Always resolve one
	// valid property from the returned membership rows.
	if (membershipError) {
		console.error('[authService] property membership lookup failed:', membershipError.message);
	}
	const membershipRows = Array.isArray(memberships) ? memberships : [];
	// Prefer the property where this authenticated account has an active staff
	// assignment. This matters when an existing OliTechs user accepts an invite
	// to a second property: do not accidentally keep loading the unrelated
	// property membership as the employee's active workspace.
	const { data: staffAssignments } = await supabase
		.from('staff_directory')
		.select('property_id')
		.eq('user_id', authUser.id)
		.eq('is_active', true);
	const staffPropertyIds = new Set((staffAssignments || []).map((row) => row.property_id));
	const membershipPropertyId = (row) => row?.property?.id || row?.property_id || null;
	const membership = membershipRows.find((row) => membershipPropertyId(row) && staffPropertyIds.has(membershipPropertyId(row)))
		|| membershipRows.find((row) => membershipPropertyId(row))
		|| null;
	const propertyId = membershipPropertyId(membership);
	// PostgREST can return the membership row while its embedded relationship
	// is unavailable (for example during schema-cache/RLS transitions). Keep
	// the membership's foreign key and resolve the property directly as a safe
	// fallback instead of incorrectly treating an existing account as a new
	// property application.
	let property = Array.isArray(membership?.property) ? (membership.property[0] || null) : (membership?.property || null);
	if (propertyId && !property) {
		const { data: propertyById, error: propertyLookupError } = await supabase
			.from('properties')
			.select('*')
			.eq('id', propertyId)
			.maybeSingle();
		if (propertyLookupError) {
			console.error('[authService] direct property lookup failed:', propertyLookupError.message);
		} else {
			property = propertyById || null;
		}
	}
	let staff = null;
	let subscription = null;
	let permissions = null;
	let entitlement = null;
	if (propertyId) {
		const { data: staffByUserId } = await supabase.from('staff_directory').select('id,full_name,email,phone,role,assigned_modules,is_active,property_id,avatar,last_login,user_id,role_id,department_id').eq('property_id', propertyId).eq('user_id', authUser.id).maybeSingle();
		const { data: staffByEmail } = staffByUserId ? { data: null } : await supabase.from('staff_directory').select('id,full_name,email,phone,role,assigned_modules,is_active,property_id,avatar,last_login,user_id,role_id,department_id').eq('property_id', propertyId).ilike('email', authUser.email || '').maybeSingle();
		staff = staffByUserId || staffByEmail || null;
		const { data: subscriptionRow, error: subscriptionError } = await supabase.rpc('fn_get_subscription', { p_property_id: propertyId });
		if (subscriptionError) console.error('[authService] subscription lookup failed:', subscriptionError.message);
		subscription = subscriptionRow || null;
		// Server-computed entitlement. A lookup failure is caught below and
		// becomes an explicit unavailable state; the shared resolver narrows
		// that outage to explicit elapsed billing dates.
		try {
			const { data: entitlementRow, error: entitlementError } = await supabase.rpc('fn_get_my_subscription_entitlement');
			if (entitlementError) throw entitlementError;
			entitlement = entitlementRow || null;
		} catch (entitlementError) {
			console.error('[authService] entitlement lookup failed:', entitlementError?.message);
			// Fail closed: an unavailable entitlement service must never grant
			// an operational session by silently treating the subscription as active.
			entitlement = {
				state: 'unavailable',
				allowed: false,
				reason: 'entitlement_unavailable',
			};
		}
		// Employee permission resolution is server-side (fn_employee_permission_
		// summary). Older deployments without the employee-management migration
		// simply leave `permissions` undefined; every consumer falls back to the
		// pre-existing role/assigned_modules behavior.
		try {
			const { data: permissionSummary, error: permissionError } = await supabase.rpc('fn_employee_permission_summary', { p_property_id: propertyId });
			if (permissionError) throw permissionError;
			permissions = permissionSummary || null;
		} catch (permissionError) {
			console.error('[authService] permission summary lookup failed:', permissionError?.message);
		}
	}

	return toAppUser({
		profile,
		property,
		propertyRole: membership?.role || null,
		staff,
		subscription,
		permissions,
		entitlement,
	});
}

export const authService = {
	async getCurrentUser() {
		try {
			return await loadCurrentUserDetails();
		} catch {
			return null;
		}
	},

	// Registers a NEW property application, per spec section 19-20:
	// account is created, a property is created in `pending` / `none`
	// package status, and the caller is added as that property's `owner`.
	// This does NOT grant PMS/POS access — the onboarding screen handles
	// showing the pending state until the platform owner approves.
	//
	// Returns either:
	//   { needsEmailConfirmation: true }              — no session yet;
	//     the property application has already been created server-side; the owner
	//     simply confirms their email and signs in to see its pending status.
	//   the app user object                            — session existed
	//     immediately (confirmation disabled/auto-confirmed project), so
	//     the property was created right away, same as before.
	async register({ name, email, password, businessName }) {
		if (!name || !email || !password) {
			throw new Error('Name, email and password are required.');
		}
		const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
			email: email.trim().toLowerCase(),
			password,
			options: {
				data: {
					full_name: name,
					// These metadata fields are consumed by the server-side auth trigger
					// so the pending application exists even when email confirmation
					// means this signUp call returns without a session.
					pending_owner_signup: true,
					pending_business_name: businessName || null,
				},
			},
		});
		if (signUpError) throw new Error(signUpError.message);

		const authUser = signUpData?.user;
		if (!authUser) {
			throw new Error('Could not create your account. Please try again.');
		}

		if (!signUpData.session) {
			// Email confirmation is required before a session exists. The
			// server-side auth trigger has already created the pending property,
			// so there is nothing to insert from this anonymous browser request.
			return { needsEmailConfirmation: true, email: authUser.email };
		}

		// We already have a session (confirmation is off, or this Supabase
		// project auto-confirms new users). The trigger should already have created
		// the application; this idempotent safety-net repairs partially deployed
		// databases without weakening RLS.
		const { error: ensureError } = await supabase.rpc('ensure_my_pending_property', {
			p_business_name: businessName || null,
		});
		if (ensureError) {
			console.error('[authService] ensure_my_pending_property failed:', ensureError.message);
			throw new Error(
				"Your account was created, but the property application could not be completed. Apply migration 0011_fix_property_registration_rls.sql in Supabase, then sign in again."
			);
		}

		return loadCurrentUserDetails();
	},

	async login({ email, password }) {
		if (!email || !password) {
			throw new Error('Email and password are required.');
		}
		const { error } = await supabase.auth.signInWithPassword({
			email: email.trim().toLowerCase(),
			password,
		});
		if (error) throw new Error(error.message);
		return loadCurrentUserDetails();
	},

	async logout() {
		try { await supabase.rpc('clear_active_staff_session'); } catch { /* migration may not be applied yet */ }
		await supabase.auth.signOut();
	},
	async listStaff(propertyId, module) {
		let query = supabase.from('staff_directory').select('id,full_name,email,phone,role,assigned_modules,is_active,property_id,avatar,last_login,user_id').eq('property_id', propertyId).eq('is_active', true).order('full_name');
		const { data, error } = await query;
		if (error) throw new Error(error.message);
		const rows = data || [];
		return module ? rows.filter((row) => Array.isArray(row.assigned_modules) && row.assigned_modules.includes(module)) : rows;
	},

	async listAllStaff(propertyId) {
		const { data, error } = await supabase.from('staff_directory').select('id,full_name,email,phone,role,assigned_modules,is_active,property_id,avatar,last_login,user_id,role_id,department_id,created_at').eq('property_id', propertyId).order('full_name');
		if (error) throw new Error(error.message); return data || [];
	},

	async createStaff({ propertyId, fullName, email, phone, role, assignedModules, pin, avatar, userId }) {
		const pinHash = await hashPin(pin);
		const { data, error } = await supabase.rpc('create_staff_member', { p_property_id: propertyId, p_full_name: fullName, p_email: email || null, p_phone: phone || null, p_role: role, p_assigned_modules: assignedModules || getDefaultModulesForRole(role), p_pin_hash: pinHash, p_avatar: avatar || null, p_user_id: userId || null });
		if (error) throw new Error(error.message); return data;
	},

	async updateStaff(id, patch) {
		const safe = { ...patch }; delete safe.pin; delete safe.pin_hash;
		const { error: updateError } = await supabase.from('staff').update(safe).eq('id', id);
		if (updateError) throw new Error(updateError.message);
		const { data, error } = await supabase.from('staff_directory').select('id,full_name,email,phone,role,assigned_modules,is_active,property_id,avatar,last_login,user_id,created_at').eq('id', id).single();
		if (error) throw new Error(error.message); return data;
	},

	async resetStaffPin(id, pin) {
		const pinHash = await hashPin(pin);
		const { error } = await supabase.rpc('reset_staff_pin', { p_staff_id: id, p_pin_hash: pinHash });
		if (error) throw new Error(error.message); return true;
	},

	async listStaffLogs(propertyId) {
		const { data, error } = await supabase.from('staff_logs').select('id,staff_id,staff_name,module,action,created_at').eq('property_id', propertyId).order('created_at', { ascending: false }).limit(200);
		if (error) throw new Error(error.message); return data || [];
	},

	async deleteStaff(id) {
		const { error } = await supabase.from('staff').delete().eq('id', id);
		if (error) throw new Error(error.message); return true;
	},

	async touchActiveStaffSession() {
		const { error } = await supabase.rpc('touch_active_staff_session');
		if (error) throw new Error(error.message);
	},

	async clearActiveStaffSession() {
		const { error } = await supabase.rpc('clear_active_staff_session');
		if (error) throw new Error(error.message);
	},

	async verifyStaffPin({ propertyId, module, pin }) {
		const pinHash = await hashPin(pin);
		const { data, error } = await supabase.rpc('verify_staff_pin', { p_property_id: propertyId, p_module: module, p_pin_hash: pinHash });
		if (error) throw new Error(error.message); return data || { ok: false };
	},

	// A selected staff profile must be verified against that exact record.
	// This prevents duplicate PINs from authenticating a different employee.
	async verifyStaffPinForStaff({ propertyId, staffId, module, pin }) {
		if (!staffId) throw new Error('Select a staff profile before entering the PIN.');
		const pinHash = await hashPin(pin);
		const { data, error } = await supabase.rpc('verify_staff_pin_for_staff', {
			p_property_id: propertyId, p_module: module, p_pin_hash: pinHash, p_staff_id: staffId,
		});
		if (error) throw new Error(error.message);
		return data || { ok: false };
	},


	async requestPasswordReset({ email }) {
		// Use the canonical production app URL for every recovery email.
		const redirectTo = 'https://app.olitechs.co.ke/reset-password';
		const { error } = await supabase.auth.resetPasswordForEmail(
			(email || '').trim().toLowerCase(),
			{ redirectTo }
		);
		if (error) throw new Error(error.message);
		// Always resolve successfully — don't reveal whether the email exists.
		return { sent: true };
	},

	async resetPassword({ newPassword }) {
		if (!newPassword) throw new Error('New password is required.');
		const { error } = await supabase.auth.updateUser({ password: newPassword });
		if (error) throw new Error(error.message);
		return { ok: true };
	},

	// Recovery-link screens: a recovery token in the URL hash is exchanged into
	// a session by supabase-js, so the screen only needs to know whether a
	// session exists and subscribe to PASSWORD_RECOVERY while it waits.
	async getSession() {
		const { data: { session } } = await supabase.auth.getSession();
		return session || null;
	},

	onAuthStateChange(callback) {
		const { data: { subscription } } = supabase.auth.onAuthStateChange(callback);
		return subscription;
	},
};
