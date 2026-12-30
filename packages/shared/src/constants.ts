export const USER_ROLES = {
    User: 'user',
    Admin: 'admin',
} as const;

export type UserRole = (typeof USER_ROLES)[keyof typeof USER_ROLES];

export const USER_ROLE_VALUES = Object.values(USER_ROLES) as [
    UserRole,
    ...UserRole[],
];

export const ALLOWED_HTTP_METHODS = [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
] as const;

export const OTP_LENGTH = 6;
export const OTP_RESEND_COOLDOWN_SECONDS = 30;
export const CHANGE_EMAIL_MAX_VERIFICATION_SENDS = 3;
