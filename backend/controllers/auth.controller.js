const User = require('../models/User');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// Helper to generate 6-digit numeric OTP
const generateOtp = () => {
    return Math.floor(100000 + Math.random() * 900000).toString();
};

const sendError = (res, status, message) => {
    return res.status(status).json({ msg: message, message });
};

const findUserByIdentifier = async (rawLookup) => {
    const lookup = (rawLookup || '').toLowerCase().trim();
    if (!lookup) return null;
    const cleanedPhone = lookup.replace(/[\s-]/g, '');
    return User.findOne({
        $or: [
            { email: lookup },
            { phone: lookup },
            { phone: cleanedPhone }
        ]
    });
};

const validateAdminSecret = (adminSecret) => {
    const configuredSecret = process.env.ADMIN_SECRET && process.env.ADMIN_SECRET.trim();
    if (!configuredSecret) {
        return { status: 500, message: 'ADMIN_SECRET is not configured' };
    }
    if (typeof adminSecret !== 'string' || adminSecret.trim() !== configuredSecret) {
        return { status: 403, message: 'Invalid admin secret' };
    }
    return null;
};

const isAdminAuthRequested = (body = {}) => {
    const { adminSecret, role, isAdmin } = body;
    return Boolean(
        isAdmin ||
        role === 'admin' ||
        (adminSecret !== undefined && adminSecret !== null && String(adminSecret).trim() !== '')
    );
};

const buildAuthPayload = (user, message) => {
    const token = jwt.sign(
        { id: user._id, role: user.role },
        process.env.JWT_SECRET,
        { expiresIn: '7d' }
    );

    return {
        success: true,
        ...(message && { msg: message, message }),
        token,
        user: {
            id: user._id,
            name: user.name,
            email: user.email,
            phone: user.phone,
            role: user.role,
            isEmailVerified: user.isEmailVerified,
            isPhoneVerified: user.isPhoneVerified
        }
    };
};

// @desc    Register a new user requiring both email and phone + trigger OTP
// @route   POST /api/auth/register
// @access  Public
exports.register = async (req, res, next) => {
    try {
        const { name, email, phone, password, adminSecret } = req.body;

        // 1. Field presence validation
        if (!name || !name.trim()) {
            return sendError(res, 400, 'Full Name is required');
        }
        if (!email || !email.trim()) {
            return sendError(res, 400, 'Email Address is required');
        }
        if (!phone || !phone.trim()) {
            return sendError(res, 400, 'Phone Number is required');
        }
        if (!password || password.length < 6) {
            return sendError(res, 400, 'Password must be at least 6 characters long');
        }

        // 2. Email format validation
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        const normalizedEmail = email.toLowerCase().trim();
        if (!emailRegex.test(normalizedEmail)) {
            return sendError(res, 400, 'Please provide a valid email address');
        }

        // 3. Phone format validation (10 to 14 digits)
        const cleanedPhone = phone.replace(/[\s-]/g, '').trim();
        const phoneRegex = /^\+?[0-9]{10,14}$/;
        if (!phoneRegex.test(cleanedPhone)) {
            return sendError(res, 400, 'Please provide a valid 10-digit mobile number');
        }

        // 4. Check that NEITHER email NOR phone already exists
        const existingEmail = await User.findOne({ email: normalizedEmail });
        if (existingEmail) {
            return sendError(res, 400, 'An account with this email address already exists');
        }

        const existingPhone = await User.findOne({ phone: cleanedPhone });
        if (existingPhone) {
            return sendError(res, 400, 'An account with this phone number already exists');
        }

        // 5. Role check (fail closed when ADMIN_SECRET is unset or mismatched)
        let role = 'user';
        if (adminSecret !== undefined && adminSecret !== null && String(adminSecret).trim() !== '') {
            const secretError = validateAdminSecret(adminSecret);
            if (secretError) {
                return sendError(res, secretError.status, secretError.message);
            }
            role = 'admin';
        }

        // 6. Hash password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // 7. Generate dual verification OTP (valid for 10 minutes)
        const otpCode = generateOtp();
        const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

        const newUser = new User({
            name: name.trim(),
            username: name.trim().toLowerCase().replace(/\s+/g, '_') + '_' + Math.floor(Math.random() * 1000),
            email: normalizedEmail,
            phone: cleanedPhone,
            password: hashedPassword,
            role,
            isEmailVerified: false,
            isPhoneVerified: false,
            emailOtp: otpCode,
            phoneOtp: otpCode,
            otpExpiresAt
        });

        const savedUser = await newUser.save();

        res.status(201).json({
            success: true,
            requiresOtp: true,
            msg: `Registration initiated! Verification OTP sent to ${cleanedPhone} and ${normalizedEmail}`,
            user: {
                id: savedUser._id,
                name: savedUser.name,
                email: savedUser.email,
                phone: savedUser.phone,
                role: savedUser.role
            },
            ...(process.env.NODE_ENV !== 'production' && { otp: otpCode })
        });
    } catch (err) {
        next(err);
    }
};

// @desc    Verify Registration OTP for Email & Phone
// @route   POST /api/auth/verify-otp
// @access  Public
exports.verifyOtp = async (req, res, next) => {
    try {
        const { email, phone, identifier, otp } = req.body;
        const lookup = (identifier || email || phone || '').toLowerCase().trim();

        if (!lookup) {
            return sendError(res, 400, 'Email or phone number is required');
        }
        if (!otp || !otp.trim()) {
            return sendError(res, 400, 'Please enter the 6-digit OTP code');
        }

        const user = await findUserByIdentifier(lookup);
        if (!user) {
            return sendError(res, 404, 'User account not found');
        }

        // Check expiration
        if (!user.otpExpiresAt || new Date(user.otpExpiresAt) < new Date()) {
            return sendError(res, 400, "OTP has expired. Please click 'Resend OTP' to get a fresh code.");
        }

        // Check OTP match
        const submittedOtp = otp.trim();
        if (user.emailOtp !== submittedOtp && user.phoneOtp !== submittedOtp) {
            return sendError(res, 400, 'Invalid OTP code. Please enter the correct 6-digit code.');
        }

        // Update verification flags
        user.isEmailVerified = true;
        user.isPhoneVerified = true;
        user.emailOtp = null;
        user.phoneOtp = null;
        user.otpExpiresAt = null;
        await user.save();

        res.json(buildAuthPayload(user, 'Dual verification complete! Your account is active.'));
    } catch (err) {
        next(err);
    }
};

// @desc    Resend OTP to Email and Phone
// @route   POST /api/auth/resend-otp
// @access  Public
exports.resendOtp = async (req, res, next) => {
    try {
        const { email, phone, identifier } = req.body;
        const lookup = (identifier || email || phone || '').toLowerCase().trim();

        if (!lookup) {
            return sendError(res, 400, 'Email or phone number is required');
        }

        const user = await findUserByIdentifier(lookup);
        if (!user) {
            return sendError(res, 404, 'User account not found');
        }

        const newOtp = generateOtp();
        user.emailOtp = newOtp;
        user.phoneOtp = newOtp;
        user.otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
        await user.save();

        res.json({
            success: true,
            msg: `New OTP generated and sent to ${user.phone} / ${user.email}`,
            ...(process.env.NODE_ENV !== 'production' && { otp: newOtp })
        });
    } catch (err) {
        next(err);
    }
};

// @desc    Authenticate via Email/Password OR Phone/Password OR OTP
// @route   POST /api/auth/login
// @access  Public
exports.login = async (req, res, next) => {
    try {
        const { identifier, email, phone, password, otp, adminSecret } = req.body;
        const loginQuery = (identifier || email || phone || '').toLowerCase().trim();

        if (!loginQuery) {
            return sendError(res, 400, 'Please enter your email address or phone number');
        }

        const adminRequested = isAdminAuthRequested(req.body);
        if (adminRequested) {
            const secretError = validateAdminSecret(adminSecret);
            if (secretError) {
                return sendError(res, secretError.status, secretError.message);
            }
        }

        const user = await findUserByIdentifier(loginQuery);
        if (!user) {
            return sendError(res, 400, 'No account found matching this email or phone number');
        }

        if (adminRequested && user.role !== 'admin') {
            return sendError(res, 403, 'Admin privileges required for this account');
        }

        // Branch 1: OTP Login
        if (otp && otp.trim()) {
            if (!user.otpExpiresAt || new Date(user.otpExpiresAt) < new Date()) {
                return sendError(res, 400, 'Login OTP has expired. Please request a new code.');
            }
            if (user.emailOtp !== otp.trim() && user.phoneOtp !== otp.trim()) {
                return sendError(res, 400, 'Invalid login OTP code.');
            }
            user.isEmailVerified = true;
            user.isPhoneVerified = true;
            user.emailOtp = null;
            user.phoneOtp = null;
            user.otpExpiresAt = null;
            await user.save();
        }
        // Branch 2: Password Login
        else if (password) {
            const isMatch = await bcrypt.compare(password, user.password);
            if (!isMatch) {
                return sendError(res, 400, 'Invalid credentials: password incorrect');
            }

            const isVerified = Boolean(user.isEmailVerified || user.isPhoneVerified);
            if (!isVerified) {
                return sendError(
                    res,
                    403,
                    'Account verification required. Please verify your email or phone with the OTP before logging in.'
                );
            }
        } else {
            return sendError(res, 400, 'Please provide either a password or OTP to authenticate');
        }

        res.json(buildAuthPayload(user));
    } catch (err) {
        next(err);
    }
};

// @desc    Send Instant Login OTP to Phone or Email (supports admin secret check)
// @route   POST /api/auth/send-login-otp
// @access  Public
exports.sendLoginOtp = async (req, res, next) => {
    try {
        const { identifier, email, phone, adminSecret } = req.body;
        const loginQuery = (identifier || email || phone || '').toLowerCase().trim();

        if (!loginQuery) {
            return sendError(res, 400, 'Please enter your registered email or phone');
        }

        const adminRequested = isAdminAuthRequested(req.body);
        if (adminRequested) {
            const secretError = validateAdminSecret(adminSecret);
            if (secretError) {
                return sendError(res, secretError.status, secretError.message);
            }
        }

        const user = await findUserByIdentifier(loginQuery);
        if (!user) {
            return sendError(res, 404, 'No registered account found with this email or phone');
        }

        if (adminRequested && user.role !== 'admin') {
            return sendError(res, 403, 'Admin privileges required for this account');
        }

        const loginOtp = generateOtp();
        user.emailOtp = loginOtp;
        user.phoneOtp = loginOtp;
        user.otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
        await user.save();

        if (process.env.NODE_ENV !== 'production') {
            console.log(`[DEV OTP] Login OTP for ${user.email}: ${loginOtp}`);
        }

        res.json({
            success: true,
            msg: `Instant Login OTP sent to ${user.phone} and ${user.email}`,
            message: `Instant Login OTP sent to ${user.phone} and ${user.email}`,
            ...(process.env.NODE_ENV !== 'production' && { otp: loginOtp })
        });
    } catch (err) {
        next(err);
    }
};

// @desc    Verify Login OTP and issue JWT (supports admin secret verification)
// @route   POST /api/auth/verify-login-otp
// @access  Public
exports.verifyLoginOtp = async (req, res, next) => {
    try {
        const { identifier, email, phone, otp, adminSecret } = req.body;
        const loginQuery = (identifier || email || phone || '').toLowerCase().trim();

        if (!loginQuery) {
            return sendError(res, 400, 'Please enter your registered email or phone');
        }
        if (!otp || !String(otp).trim()) {
            return sendError(res, 400, 'Please enter the 6-digit OTP code');
        }

        const adminRequested = isAdminAuthRequested(req.body);
        if (adminRequested) {
            const secretError = validateAdminSecret(adminSecret);
            if (secretError) {
                return sendError(res, secretError.status, secretError.message);
            }
        }

        const user = await findUserByIdentifier(loginQuery);
        if (!user) {
            return sendError(res, 404, 'No registered account found with this email or phone');
        }

        if (adminRequested && user.role !== 'admin') {
            return sendError(res, 403, 'Admin privileges required for this account');
        }

        if (!user.otpExpiresAt || new Date(user.otpExpiresAt) < new Date()) {
            return sendError(res, 400, 'Login OTP has expired. Please request a new code.');
        }

        const submittedOtp = String(otp).trim();
        if (user.emailOtp !== submittedOtp && user.phoneOtp !== submittedOtp) {
            return sendError(res, 400, 'Invalid login OTP code.');
        }

        user.isEmailVerified = true;
        user.isPhoneVerified = true;
        user.emailOtp = null;
        user.phoneOtp = null;
        user.otpExpiresAt = null;
        await user.save();

        res.json(buildAuthPayload(user, 'Login OTP verified successfully.'));
    } catch (err) {
        next(err);
    }
};

// @desc    Get logged in user profile
// @route   GET /api/auth/me
// @access  Private
exports.getProfile = async (req, res, next) => {
    try {
        const user = await User.findById(req.user.id).select('-password');
        if (!user) {
            return sendError(res, 404, 'User profile not found');
        }
        res.json(user);
    } catch (err) {
        next(err);
    }
};
