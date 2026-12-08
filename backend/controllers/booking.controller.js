const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const Show = require('../models/Show');
const Payment = require('../models/Payment');

// @desc    Create a new movie booking & record payment
// @route   POST /api/bookings
// @access  Private
exports.createBooking = async (req, res, next) => {
    try {
        const { movieId, movieTitle, theaterId, theaterName, showId, showTime, showDate, seats, totalAmount, paymentMethod } = req.body;

        // Input validation
        if (!movieId) {
            return res.status(400).json({ msg: 'Movie ID is required' });
        }
        if (!movieTitle || !movieTitle.trim()) {
            return res.status(400).json({ msg: 'Movie title is required' });
        }
        if (!seats || !Array.isArray(seats) || seats.length === 0) {
            return res.status(400).json({ msg: 'Please select at least one seat to book' });
        }
        const uniqueSeats = [...new Set(seats.map(s => String(s).trim()).filter(Boolean))];
        if (uniqueSeats.length === 0) {
            return res.status(400).json({ msg: 'Please select at least one seat to book' });
        }
        if (totalAmount === undefined || totalAmount === null || totalAmount <= 0) {
            return res.status(400).json({ msg: 'Valid total amount is required' });
        }

        // Atomically claim seats and purge expired/consumed locks when showId is provided
        if (showId) {
            if (!mongoose.Types.ObjectId.isValid(showId)) {
                return res.status(400).json({ msg: 'Invalid show ID' });
            }

            const now = new Date();
            const updatedShow = await Show.findOneAndUpdate(
                {
                    _id: showId,
                    bookedSeats: { $nin: uniqueSeats },
                    lockedSeats: {
                        $not: {
                            $elemMatch: {
                                seatNumber: { $in: uniqueSeats },
                                userId: { $ne: req.user.id },
                                expiresAt: { $gt: now }
                            }
                        }
                    }
                },
                {
                    $addToSet: { bookedSeats: { $each: uniqueSeats } },
                    $pull: {
                        lockedSeats: {
                            $or: [
                                { seatNumber: { $in: uniqueSeats } },
                                { expiresAt: { $lte: now } }
                            ]
                        }
                    }
                },
                { new: true }
            );

            if (!updatedShow) {
                return res.status(409).json({
                    msg: 'One or more selected seats are no longer available'
                });
            }
        }

        // Create booking and payment records; roll back seat claim if persistence fails
        let savedBooking = null;
        try {
            const newBooking = new Booking({
                userId: req.user.id,
                movieId,
                movieTitle: movieTitle.trim(),
                theaterId: theaterId || undefined,
                theaterName: theaterName ? theaterName.trim() : 'IMovies Grand Screen',
                showId: showId || undefined,
                showTime: showTime || '07:30 PM',
                showDate: showDate ? new Date(showDate) : new Date(),
                seats: uniqueSeats,
                totalAmount: Number(totalAmount),
                status: 'Confirmed',
                paymentStatus: 'Paid',
                paymentMethod: paymentMethod || 'UPI / Card'
            });

            savedBooking = await newBooking.save();

            // Create associated Payment record
            const transactionId = 'TXN-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6).toUpperCase();
            const paymentRecord = new Payment({
                bookingId: savedBooking._id,
                userId: req.user.id,
                transactionId,
                amount: savedBooking.totalAmount,
                paymentMethod: paymentMethod === 'Card' ? 'Card' : 'UPI',
                status: 'Success'
            });
            await paymentRecord.save();

            res.status(201).json({
                success: true,
                booking: savedBooking,
                payment: paymentRecord
            });
        } catch (persistErr) {
            if (savedBooking) {
                await Booking.findByIdAndDelete(savedBooking._id).catch(() => {});
            }
            if (showId) {
                await Show.findByIdAndUpdate(showId, {
                    $pull: { bookedSeats: { $in: uniqueSeats } }
                }).catch(() => {});
            }
            throw persistErr;
        }
    } catch (err) {
        next(err);
    }
};

// @desc    Get all bookings made by the currently logged-in user
// @route   GET /api/bookings/user
// @access  Private
exports.getUserBookings = async (req, res, next) => {
    try {
        const userBookings = await Booking.find({ userId: req.user.id })
            .sort({ createdAt: -1 });

        res.json(userBookings);
    } catch (err) {
        next(err);
    }
};

// @desc    Get all bookings across the platform (Admin analytics)
// @route   GET /api/bookings
// @access  Private/Admin
exports.getAllBookings = async (req, res, next) => {
    try {
        const allBookings = await Booking.find()
            .populate('userId', 'name email')
            .sort({ createdAt: -1 });

        res.json(allBookings);
    } catch (err) {
        next(err);
    }
};

// @desc    Get single booking by ID
// @route   GET /api/bookings/:id
// @access  Private
exports.getBookingById = async (req, res, next) => {
    try {
        const booking = await Booking.findById(req.params.id)
            .populate('userId', 'name email');

        if (!booking) {
            return res.status(404).json({ msg: 'Booking not found' });
        }

        // Verify ownership (or admin)
        if (booking.userId._id.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ msg: 'Not authorized to view this booking' });
        }

        const payment = await Payment.findOne({ bookingId: booking._id });
        res.json({ booking, payment });
    } catch (err) {
        if (err.kind === 'ObjectId') {
            return res.status(404).json({ msg: 'Booking not found' });
        }
        next(err);
    }
};

// @desc    Cancel a booking and release booked seats
// @route   PUT /api/bookings/:id/cancel
// @access  Private
exports.cancelBooking = async (req, res, next) => {
    try {
        const booking = await Booking.findById(req.params.id);
        if (!booking) {
            return res.status(404).json({ msg: 'Booking not found' });
        }

        // Check ownership or admin
        if (booking.userId.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ msg: 'Not authorized to cancel this booking' });
        }

        if (booking.status === 'Cancelled') {
            return res.status(400).json({ msg: 'This booking is already cancelled' });
        }

        // Atomically release seats from show if applicable
        if (booking.showId && booking.seats?.length) {
            await Show.findByIdAndUpdate(booking.showId, {
                $pull: { bookedSeats: { $in: booking.seats } }
            });
        }

        booking.status = 'Cancelled';
        booking.paymentStatus = 'Refunded';
        await booking.save();

        // Update payment record to Refunded
        await Payment.findOneAndUpdate(
            { bookingId: booking._id },
            { status: 'Refunded' }
        );

        res.json({
            msg: 'Booking cancelled successfully and refund processed',
            booking
        });
    } catch (err) {
        if (err.kind === 'ObjectId') {
            return res.status(404).json({ msg: 'Booking not found' });
        }
        next(err);
    }
};
