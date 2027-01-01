import type { RoundSeed } from '@/domain/watchLink'
import type { ApiCourse } from '@/api/types'

const PARS = [4, 5, 3, 4, 4, 3, 5, 4, 4, 4, 3, 5, 4, 4, 4, 3, 4, 5]
const YARDS = [382, 512, 164, 401, 356, 178, 534, 419, 367, 395, 151, 498, 372, 428, 340, 189, 406, 521]
const INDEX = [9, 3, 17, 1, 11, 15, 5, 7, 13, 8, 18, 4, 12, 2, 14, 16, 6, 10]

export const SAMPLE_SEED: RoundSeed = {
  id: 'sample-round',
  courseId: 'sample-course',
  courseName: 'Sample Course',
  clubName: 'Sample Course',
  gender: 'male',
  teeName: 'White',
  roundLength: '18',
  date: '2027-01-01T09:00:00.000Z',
  holes: PARS.map((par, i) => ({ holeNumber: i + 1, par, yardage: YARDS[i], handicap: INDEX[i] })),
}

/** So "New round" works with no network. */
export const SAMPLE_COURSE: ApiCourse & { cachedAt: string; hydrated: true } = {
  id: 'sample-course',
  club_name: 'Sample Course',
  course_name: 'Sample Course',
  location: {},
  tees: {
    male: [
      {
        tee_name: 'White',
        course_rating: 71.2,
        slope_rating: 126,
        total_yards: YARDS.reduce((a, b) => a + b),
        number_of_holes: 18,
        par_total: PARS.reduce((a, b) => a + b),
        holes: PARS.map((par, i) => ({ par, yardage: YARDS[i], handicap: INDEX[i] })),
      },
    ],
  },
  cachedAt: '2027-01-01T09:00:00.000Z',
  hydrated: true,
} as never
