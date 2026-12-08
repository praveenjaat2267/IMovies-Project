const Show = require('../models/Show');
const Movie = require('../models/Movie');
const Theater = require('../models/Theater');
const { seedShowsForMovie, ensureTheaters } = require('../utils/showSeeder');

// @desc    Get all shows with movie & theater populated
// @route   GET /api/shows
// @access  Public
exports.getAllShows = async (req, res, next) => {
    try {
        const { movieId, theaterId } = req.query;
        let query = {};
        if (movieId) query.movie = movieId;
        if (theaterId) query.theater = theaterId;

        const shows = await Show.find(query)
            .populate('movie', 'title genre language duration posterUrl')
            .populate('theater', 'name city address')
            .sort({ showDate: 1, showTime: 1 });

        res.json(shows);
    } catch (err) {
        next(err);
    }
};

// @desc    Get shows by Movie ID
// @route   GET /api/shows/movie/:movieId
// @access  Public
exports.getShowsByMovie = async (req, res, next) => {
    try {
        const shows = await Show.find({ movie: req.params.movieId })
            .populate('theater', 'name city address screens')
            .sort({ showDate: 1, showTime: 1 });

        res.json(shows);
    } catch (err) {
        next(err);
    }
};

// @desc    Get single show details by ID (including booked & locked seats)
// @route   GET /api/shows/:id
// @access  Public
exports.getShowById = async (req, res, next) => {
    try {
        const show = await Show.findByIdAndUpdate(
            req.params.id,
            { $pull: { lockedSeats: { expiresAt: { $lte: new Date() } } } },
            { new: true }
        )
            .populate('movie')
            .populate('theater');

        if (!show) {
            return res.status(404).json({ msg: 'Show not found' });
        }

        res.json(show);
    } catch (err) {
        if (err.kind === 'ObjectId') {
            return res.status(404).json({ msg: 'Show not found' });
        }
        next(err);
    }
};

// @desc    Temporarily lock selected seats during checkout (Seat Locking Mechanism)
// @route   POST /api/shows/:id/lock-seats
// @access  Private
exports.lockSeats = async (req, res, next) => {
    try {
        const { seats, lockDurationMinutes } = req.body;
        const showId = req.params.id;

        if (!seats || !Array.isArray(seats) || seats.length === 0) {
            return res.status(400).json({ msg: 'Please provide an array of seats to lock' });
        }
        const uniqueSeats = [...new Set(seats.map(s => String(s).trim()).filter(Boolean))];
        if (uniqueSeats.length === 0) {
            return res.status(400).json({ msg: 'Please provide an array of seats to lock' });
        }

        const now = new Date();
        const durationMinutes = Number(lockDurationMinutes) || 5;
        const expiresAt = new Date(now.getTime() + durationMinutes * 60 * 1000);
        const lockEntries = uniqueSeats.map(seat => ({
            seatNumber: seat,
            userId: req.user.id,
            lockedAt: now,
            expiresAt
        }));

        // Atomically purge expired locks and any prior locks by this user on these seats
        const cleanedShow = await Show.findByIdAndUpdate(
            showId,
            {
                $pull: {
                    lockedSeats: {
                        $or: [
                            { expiresAt: { $lte: now } },
                            { userId: req.user.id, seatNumber: { $in: uniqueSeats } }
                        ]
                    }
                }
            },
            { new: true }
        );

        if (!cleanedShow) {
            return res.status(404).json({ msg: 'Show not found' });
        }

        // Atomically acquire seat locks only if unbooked and unlocked by others
        const lockedShow = await Show.findOneAndUpdate(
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
                $push: { lockedSeats: { $each: lockEntries } }
            },
            { new: true }
        );

        if (!lockedShow) {
            const latestShow = await Show.findById(showId);
            if (!latestShow) {
                return res.status(404).json({ msg: 'Show not found' });
            }
            const alreadyBooked = uniqueSeats.filter(seat => latestShow.bookedSeats.includes(seat));
            if (alreadyBooked.length > 0) {
                return res.status(400).json({
                    msg: `Seat(s) [${alreadyBooked.join(', ')}] have already been booked.`
                });
            }
            const lockedSeatNumbers = (latestShow.lockedSeats || [])
                .filter(l => uniqueSeats.includes(l.seatNumber) && l.userId.toString() !== req.user.id && new Date(l.expiresAt) > now)
                .map(l => l.seatNumber);
            return res.status(409).json({
                msg: `Seat(s) [${lockedSeatNumbers.join(', ')}] are currently reserved by another customer. Please choose different seats.`,
                lockedSeats: lockedSeatNumbers
            });
        }

        res.json({
            success: true,
            msg: `Seats [${uniqueSeats.join(', ')}] locked for ${durationMinutes} minutes.`,
            lockedSeats: uniqueSeats,
            expiresAt,
            lockTimeoutSeconds: durationMinutes * 60
        });
    } catch (err) {
        next(err);
    }
};

// @desc    Release temporarily locked seats
// @route   POST /api/shows/:id/unlock-seats
// @access  Private
exports.unlockSeats = async (req, res, next) => {
    try {
        const { seats } = req.body;
        const showId = req.params.id;

        const pullFilter = (seats && Array.isArray(seats) && seats.length > 0)
            ? { userId: req.user.id, seatNumber: { $in: seats } }
            : { userId: req.user.id };

        const show = await Show.findByIdAndUpdate(
            showId,
            { $pull: { lockedSeats: pullFilter } },
            { new: true }
        );

        if (!show) {
            return res.status(404).json({ msg: 'Show not found' });
        }

        res.json({
            success: true,
            msg: 'Seats released successfully.'
        });
    } catch (err) {
        next(err);
    }
};

// @desc    Create a new show
// @route   POST /api/shows
// @access  Private/Admin
exports.createShow = async (req, res, next) => {
    try {
        const { movie, theater, screenNumber, showTime, showDate, ticketPrice } = req.body;

        if (!movie) return res.status(400).json({ msg: 'Movie ID is required' });
        if (!theater) return res.status(400).json({ msg: 'Theater ID is required' });
        if (!showTime) return res.status(400).json({ msg: 'Show time is required' });

        const newShow = new Show({
            movie,
            theater,
            screenNumber: screenNumber || 1,
            showTime,
            showDate: showDate ? new Date(showDate) : new Date(),
            ticketPrice: ticketPrice ? Number(ticketPrice) : 150,
            bookedSeats: []
        });

        const savedShow = await newShow.save();
        const populated = await Show.findById(savedShow._id)
            .populate('movie', 'title')
            .populate('theater', 'name');

        res.status(201).json(populated);
    } catch (err) {
        next(err);
    }
};

// @desc    Delete a show
// @route   DELETE /api/shows/:id
// @access  Private/Admin
exports.deleteShow = async (req, res, next) => {
    try {
        const deletedShow = await Show.findByIdAndDelete(req.params.id);
        if (!deletedShow) {
            return res.status(404).json({ msg: 'Show not found' });
        }
        res.json({ msg: 'Show deleted successfully', deletedId: req.params.id });
    } catch (err) {
        if (err.kind === 'ObjectId') {
            return res.status(404).json({ msg: 'Show not found' });
        }
        next(err);
    }
};

// @desc    Sync / regenerate all multi-city shows for a given movie (Admin only)
// @route   POST /api/shows/sync/:movieId
// @access  Private/Admin
exports.syncShowsForMovie = async (req, res, next) => {
    try {
        const movie = await Movie.findById(req.params.movieId);
        if (!movie) {
            return res.status(404).json({ msg: 'Movie not found' });
        }

        const theaters = await ensureTheaters();
        const count = await seedShowsForMovie(movie._id, theaters);

        const total = await Show.countDocuments({ movie: movie._id });
        res.json({
            success: true,
            msg: `Synced ${count} new show slots for "${movie.title}" across ${theaters.length} theaters.`,
            newSlots: count,
            totalShows: total
        });
    } catch (err) {
        if (err.kind === 'ObjectId') {
            return res.status(404).json({ msg: 'Movie not found' });
        }
        next(err);
    }
};
