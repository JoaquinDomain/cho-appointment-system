#!/usr/bin/env node
// Database diagnostic tool - checks the MySQL connection and data
import { createPool, loadEnv } from './db-env.mjs'

async function checkDatabase() {
  console.log('Checking MySQL database connection...\n')

  let pool = null
  try {
    pool = createPool(loadEnv())
    // Check if we can connect to the database
    console.log('1. Testing database connection...')
    await pool.query('SELECT 1 AS test')
    const [[ver]] = await pool.query('SELECT VERSION() AS v')
    console.log(`Connected. Server version: ${ver.v}\n`)

    // Check if appointments table exists
    console.log('2. Checking appointments table...')
    const [tableCheck] = await pool.query(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
      ['appointments']
    )
    if (tableCheck.length > 0) {
      console.log('Appointments table exists\n')
    } else {
      console.log('Appointments table NOT found - apply mysql/schema.sql\n')
      process.exitCode = 1
      return
    }

    // Check total appointments
    console.log('3. Counting total appointments...')
    const [countResult] = await pool.query('SELECT COUNT(*) AS count FROM appointments')
    console.log(`Total appointments: ${countResult[0].count}\n`)

    // Check recent appointments
    console.log('4. Checking recent appointments...')
    const [recent] = await pool.query(
      'SELECT id, patient_name, appointment_date, status, created_at FROM appointments ORDER BY created_at DESC LIMIT 5'
    )
    if (recent.length > 0) {
      console.log('Recent appointments:')
      for (const apt of recent) {
        console.log(`   - ID: ${apt.id}`)
        console.log(`     Patient: ${apt.patient_name}`)
        console.log(`     Date: ${apt.appointment_date}`)
        console.log(`     Status: ${apt.status || 'pending'}`)
        console.log(`     Created: ${apt.created_at}\n`)
      }
    } else {
      console.log('No appointments found in database\n')
    }

    // Check admin-managed capacity table
    console.log('5. Checking test_capacities table...')
    const [capacityCheck] = await pool.query(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
      ['test_capacities']
    )
    if (capacityCheck.length === 0) {
      console.log(
        'test_capacities table NOT found - apply mysql/migrate_test_capacities.sql\n'
      )
      process.exitCode = 1
    } else {
      const [capacityCount] = await pool.query('SELECT COUNT(*) AS count FROM test_capacities')
      console.log(`test_capacities rows: ${capacityCount[0].count}`)
      const [walkinColumn] = await pool.query(
        'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        ['test_capacities', 'max_walkin_capacity']
      )
      if (walkinColumn.length === 0) {
        console.log(
          'test_capacities.max_walkin_capacity column NOT found - apply mysql/migrate_test_capacities.sql\n'
        )
        process.exitCode = 1
      } else {
        console.log('test_capacities walk-in capacity column exists\n')
      }
    }

    // Check admin users
    console.log('6. Checking admin users...')
    const [adminColumns] = await pool.query(
      `SELECT column_name AS name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'admin_users'`
    )
    const adminPresent = new Set(adminColumns.map((column) => column.name))
    const requiredAdminColumns = [
      'role',
      'is_active',
      'must_change_password',
      'last_login_at',
      'full_name',
      'username',
    ]
    const missingAdminColumns = requiredAdminColumns.filter((name) => !adminPresent.has(name))
    if (missingAdminColumns.length > 0) {
      console.log(
        `admin_users is missing ${missingAdminColumns.join(', ')} - apply mysql/migrate_admin_management.sql\n`
      )
      process.exitCode = 1
    } else {
      console.log('Admin role/status/profile columns exist')
    }

    const adminFields = ['email']
    if (adminPresent.has('full_name')) adminFields.push('full_name')
    if (adminPresent.has('username')) adminFields.push('username')
    if (adminPresent.has('role')) adminFields.push('role')
    if (adminPresent.has('is_active')) adminFields.push('is_active')
    const [adminCheck] = await pool.query(`SELECT ${adminFields.join(', ')} FROM admin_users`)
    if (adminCheck.length > 0) {
      console.log('Admin users:')
      for (const admin of adminCheck) {
        const role = admin.role ? ` (${admin.role})` : ''
        const state = Number(admin.is_active) === 0 ? ' [inactive]' : ''
        const username = admin.username ? ` @${admin.username}` : ''
        const name = admin.full_name ? ` ${admin.full_name}` : ''
        console.log(`   - ${admin.email}${name}${username}${role}${state}`)
      }
      const activeSuperadmins = adminCheck.filter(
        (admin) => admin.role === 'superadmin' && Number(admin.is_active) !== 0
      ).length
      if (activeSuperadmins === 0) {
        console.log(
          '\nWARNING: no active superadmin found - run scripts/provision-superadmin.mjs\n'
        )
      }
      console.log()
    } else {
      console.log(
        'No admin users found - run scripts/provision-superadmin.mjs for the first superadmin\n'
      )
    }

    console.log('7. Checking admin audit log...')
    const [auditCheck] = await pool.query(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
      ['admin_audit_log']
    )
    if (auditCheck.length === 0) {
      console.log(
        'admin_audit_log table NOT found - apply mysql/migrate_admin_management.sql\n'
      )
      process.exitCode = 1
    } else {
      const [auditIp] = await pool.query(
        'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        ['admin_audit_log', 'ip_address']
      )
      if (auditIp.length === 0) {
        console.log(
          'admin_audit_log.ip_address column NOT found - apply mysql/migrate_admin_management.sql\n'
        )
        process.exitCode = 1
      }
      const [auditCount] = await pool.query('SELECT COUNT(*) AS count FROM admin_audit_log')
      console.log(`admin_audit_log rows: ${auditCount[0].count}\n`)
    }

    console.log('Database check complete')
  } catch (error) {
    console.error('Database check failed:', error instanceof Error ? error.message : error)
    if (String(error.message).includes('Missing MySQL env')) {
      console.error('\nMySQL environment variables are not set.')
      console.error('Please set the following environment variables:')
      console.error('  - MYSQL_HOST')
      console.error('  - MYSQL_PORT')
      console.error('  - MYSQL_DATABASE')
      console.error('  - MYSQL_USER')
      console.error('  - MYSQL_PASSWORD')
    }
    process.exitCode = 1
  } finally {
    if (pool) await pool.end()
  }
}

await checkDatabase()
