INSERT INTO roles (name) VALUES
    ('Senior Software Engineer'),
    ('Product Manager'),
    ('UX Designer'),
    ('Junior Developer'),
    ('Administrator')
ON CONFLICT (name) DO NOTHING;

INSERT INTO departments (
    name,
    sign_in_time,
    grace_time_minutes,
    business_address,
    business_latitude,
    business_longitude,
    allowed_radius_meters
) VALUES
    ('Engineering', '09:00', 15, '100 Tech Park Way, San Francisco, CA 94105', 37.7749, -122.4194, 500),
    ('Product', '09:30', 20, '200 Silicon Avenue, San Jose, CA 95113', 37.3382, -121.8863, 500),
    ('Design', '09:00', 15, '300 Creative Studio Blvd, Los Angeles, CA 90012', 34.0522, -118.2437, 500),
    ('Human Resources', '08:30', 15, '400 Corporate Plaza, San Francisco, CA 94105', 37.7749, -122.4194, 500)
ON CONFLICT (name) DO NOTHING;

INSERT INTO leave_types (name, description) VALUES
    ('Vacation', 'Annual paid time off for rest and relaxation.'),
    ('Sick Leave', 'For personal illness or injury.'),
    ('Personal Day', 'For personal matters and appointments.'),
    ('Bereavement', 'For time off following the death of a loved one.')
ON CONFLICT (name) DO NOTHING;

INSERT INTO leave_policies (role_id, leave_type_id, days_allowed)
SELECT r.id, lt.id, policies.days_allowed
FROM (VALUES
    ('Senior Software Engineer', 'Vacation', 25),
    ('Senior Software Engineer', 'Sick Leave', 10),
    ('Senior Software Engineer', 'Personal Day', 5),
    ('Product Manager', 'Vacation', 20),
    ('UX Designer', 'Vacation', 20),
    ('Junior Developer', 'Vacation', 15),
    ('Product Manager', 'Personal Day', 5)
) AS policies(role_name, leave_type_name, days_allowed)
JOIN roles r ON r.name = policies.role_name
JOIN leave_types lt ON lt.name = policies.leave_type_name
ON CONFLICT (role_id, leave_type_id) DO NOTHING;

INSERT INTO carry_forward_policies (leave_type_id, max_days, expiry_months)
SELECT lt.id, policies.max_days, policies.expiry_months
FROM (VALUES
    ('Vacation', 5, 3),
    ('Personal Day', 2, 12)
) AS policies(leave_type_name, max_days, expiry_months)
JOIN leave_types lt ON lt.name = policies.leave_type_name
ON CONFLICT (leave_type_id) DO NOTHING;

INSERT INTO payroll_components (name, type, description) VALUES
    ('Basic Salary', 'Earning', 'The base salary component.'),
    ('Housing Allowance', 'Earning', 'Allowance for housing (HRA).'),
    ('Provident Fund (PF)', 'Deduction', 'Statutory 12% PF contribution on Basic Salary.'),
    ('Employee State Insurance (ESI/ESU)', 'Deduction', 'Statutory 0.75% ESI/ESU contribution on Gross Salary.'),
    ('Tax Deducted at Source (TDS)', 'Deduction', 'Statutory TDS withheld according to income tax slabs.'),
    ('Income Tax', 'Deduction', 'Statutory tax withholding.'),
    ('Health Insurance', 'Deduction', 'Health premium.')
ON CONFLICT (name) DO NOTHING;
